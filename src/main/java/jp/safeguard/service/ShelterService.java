package jp.safeguard.service;

import com.github.benmanes.caffeine.cache.Cache;
import com.github.benmanes.caffeine.cache.Caffeine;
import jp.safeguard.client.GsiShelterClient;
import jp.safeguard.exception.ShelterNotFoundException;
import jp.safeguard.mapper.ShelterMapper;
import jp.safeguard.model.dto.NearbyShelters;
import jp.safeguard.model.dto.ShelterResult;
import jp.safeguard.model.entity.Shelter;
import jp.safeguard.util.GeoUtils;
import jp.safeguard.util.SupportedLang;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Predicate;

/**
 * 避難所サービス。距離計算・徒歩時間算出・並び替え。
 * 避難所は国土地理院の全国データ（タイル単位で取得・24時間キャッシュ）から探す。
 * 国土地理院に1枚も繋がらないときだけ、DB の同梱サンプル（大阪）で代用する。
 * DB は参照のみなので readOnly（詳細設計書 9.4）。
 */
@Service
@Transactional(readOnly = true)
public class ShelterService {

    private static final Logger log = LoggerFactory.getLogger(ShelterService.class);

    /** 徒歩速度 分速80m（不動産公正競争規約と同じ基準） */
    public static final double WALK_METERS_PER_MINUTE = 80.0;
    public static final int MAX_RESULTS = 100; // その地域の避難所をまとめて表示（近い順）

    /** 国土地理院タイルのズーム。1枚が約30km四方で、半径20kmでも最大3×3枚。 */
    static final int TILE_ZOOM = 10;

    private final ShelterMapper shelterMapper;
    private final GsiShelterClient gsiClient;

    /** key = layer/z/x/y。避難場所の指定はめったに変わらないので24時間保持。件数で上限を決める（Render 無料枠 512MB）。 */
    private final Cache<String, List<Shelter>> tileCache = Caffeine.newBuilder()
            .maximumWeight(200_000)
            .weigher((String k, List<Shelter> v) -> Math.max(1, v.size()))
            .expireAfterWrite(Duration.ofHours(24))
            .build();

    /** タイルを並列に取得する。災害時に国土地理院へ負荷をかけすぎない数にとどめる。 */
    private final ExecutorService tileExecutor = Executors.newFixedThreadPool(12, r -> {
        Thread t = new Thread(r, "gsi-tile");
        t.setDaemon(true);
        return t;
    });

    public ShelterService(ShelterMapper shelterMapper, GsiShelterClient gsiClient) {
        this.shelterMapper = shelterMapper;
        this.gsiClient = gsiClient;
    }

    /**
     * 周辺の避難所を近い順に最大10件返す。
     *
     * @param type earthquake / tsunami / flood / null
     */
    public NearbyShelters findNearby(double lat, double lon, int radiusKm, String type, String lang) {
        double dLat = GeoUtils.latDelta(radiusKm);
        double dLon = GeoUtils.lonDelta(radiusKm, lat);
        double minLat = lat - dLat, maxLat = lat + dLat, minLon = lon - dLon, maxLon = lon + dLon;
        double radiusM = radiusKm * 1000.0;
        String l = SupportedLang.normalize(lang);

        List<Shelter> candidates = fetchGsi(minLat, maxLat, minLon, maxLon, type);
        String source = NearbyShelters.SOURCE_GSI;
        if (candidates == null) {
            candidates = shelterMapper.findInBox(minLat, maxLat, minLon, maxLon, type);
            source = NearbyShelters.SOURCE_SAMPLE;
        }

        List<ShelterResult> results = candidates.stream()
                .map(s -> toResult(s, lat, lon, l))
                .filter(r -> r.distanceM() <= radiusM)
                .sorted(Comparator.comparingInt(ShelterResult::distanceM))
                .limit(MAX_RESULTS)
                .toList();
        return new NearbyShelters(source, results);
    }

    /** 詳細モーダル用に1件取得。DB → 取得済みの国土地理院データの順に探す。無ければ例外。 */
    public Shelter findById(Long id) {
        Shelter s = shelterMapper.findById(id);
        if (s != null) {
            return s;
        }
        return tileCache.asMap().values().stream()
                .flatMap(List::stream)
                .filter(x -> x.getId().equals(id))
                .findFirst()
                .orElseThrow(() -> new ShelterNotFoundException(id));
    }

    /** 距離(m)から徒歩分数を算出（切り上げ）。800m → 10分。 */
    public static int walkMinutes(double distanceM) {
        return (int) Math.ceil(distanceM / WALK_METERS_PER_MINUTE);
    }

    /**
     * 範囲にかかるタイルを全レイヤー分取り、同じ施設（レイヤーをまたいで重複する）をまとめる。
     * 1枚も取れなかったら null（呼び出し側がサンプルに切り替える）。一部だけ失敗したら取れた分で返す。
     */
    List<Shelter> fetchGsi(double minLat, double maxLat, double minLon, double maxLon, String type) {
        int xMin = tileX(minLon), xMax = tileX(maxLon);
        int yMin = tileY(maxLat), yMax = tileY(minLat); // タイルの y は北が小さい
        List<CompletableFuture<List<Shelter>>> futures = new ArrayList<>();
        for (String layer : layersFor(type)) {
            for (int x = xMin; x <= xMax; x++) {
                for (int y = yMin; y <= yMax; y++) {
                    String key = layer + "/" + TILE_ZOOM + "/" + x + "/" + y;
                    int tx = x, ty = y;
                    futures.add(CompletableFuture.supplyAsync(
                            () -> tileCache.get(key, k -> gsiClient.fetchTile(layer, TILE_ZOOM, tx, ty)),
                            tileExecutor));
                }
            }
        }

        Map<Long, Shelter> merged = new LinkedHashMap<>();
        int ok = 0;
        for (CompletableFuture<List<Shelter>> f : futures) {
            try {
                for (Shelter s : f.join()) {
                    if (s.getLatitude().doubleValue() >= minLat && s.getLatitude().doubleValue() <= maxLat
                            && s.getLongitude().doubleValue() >= minLon && s.getLongitude().doubleValue() <= maxLon) {
                        merged.putIfAbsent(s.getId(), s);
                    }
                }
                ok++;
            } catch (RuntimeException e) {
                // 位置（緯度経度）はログに出さない
                log.warn("GSI tile fetch failed: {}", e.getCause() != null
                        ? e.getCause().getClass().getSimpleName() : e.getClass().getSimpleName());
            }
        }
        if (ok == 0) {
            return null;
        }
        return merged.values().stream().filter(typeFilter(type)).toList();
    }

    private static List<String> layersFor(String type) {
        if (type == null) {
            return List.of(GsiShelterClient.LAYER_EARTHQUAKE, GsiShelterClient.LAYER_TSUNAMI,
                    GsiShelterClient.LAYER_FLOOD, GsiShelterClient.LAYER_INLAND_FLOOD);
        }
        return switch (type) {
            case "earthquake" -> List.of(GsiShelterClient.LAYER_EARTHQUAKE);
            case "tsunami" -> List.of(GsiShelterClient.LAYER_TSUNAMI);
            case "flood" -> List.of(GsiShelterClient.LAYER_FLOOD, GsiShelterClient.LAYER_INLAND_FLOOD);
            default -> List.of();
        };
    }

    private static Predicate<Shelter> typeFilter(String type) {
        if (type == null) {
            return s -> true;
        }
        return switch (type) {
            case "earthquake" -> s -> Boolean.TRUE.equals(s.getEarthquake());
            case "tsunami" -> s -> Boolean.TRUE.equals(s.getTsunami());
            case "flood" -> s -> Boolean.TRUE.equals(s.getFlood());
            default -> s -> true;
        };
    }

    static int tileX(double lon) {
        return (int) Math.floor((lon + 180.0) / 360.0 * (1 << TILE_ZOOM));
    }

    static int tileY(double lat) {
        double r = Math.toRadians(lat);
        return (int) Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << TILE_ZOOM));
    }

    private ShelterResult toResult(Shelter s, double lat, double lon, String lang) {
        double sLat = s.getLatitude().doubleValue();
        double sLon = s.getLongitude().doubleValue();
        double d = GeoUtils.distanceMeters(lat, lon, sLat, sLon);
        return new ShelterResult(
                s.getId(),
                s.nameFor(lang),
                s.getNameJa(),
                s.getAddress(),
                sLat,
                sLon,
                (int) Math.round(d),
                walkMinutes(d),
                s.getCapacity(),
                Boolean.TRUE.equals(s.getEarthquake()),
                Boolean.TRUE.equals(s.getTsunami()),
                Boolean.TRUE.equals(s.getFlood()));
    }
}
