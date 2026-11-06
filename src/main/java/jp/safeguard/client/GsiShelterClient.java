package jp.safeguard.client;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jp.safeguard.model.entity.Shelter;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

import java.io.IOException;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * 国土地理院「指定緊急避難場所データ」のベクトルタイル（GeoJSON）への HTTP アクセス。
 * https://cyberjapandata.gsi.go.jp/xyz/skhb0N/{z}/{x}/{y}.geojson
 * 全国の市区町村が指定した避難場所が、災害種別ごとのレイヤーで入っている。
 * 業務ロジック（範囲計算・キャッシュ・並び替え）は持たない。外部連携専用。
 */
@Component
public class GsiShelterClient {

    /** レイヤー。properties の disasterN は施設が対応する全種別（どのレイヤーでも同じ）。 */
    public static final String LAYER_FLOOD = "skhb01";        // 洪水
    public static final String LAYER_EARTHQUAKE = "skhb04";   // 地震
    public static final String LAYER_TSUNAMI = "skhb05";      // 津波
    public static final String LAYER_INLAND_FLOOD = "skhb07"; // 内水氾濫（大雨）

    private final RestClient restClient;
    private final ObjectMapper objectMapper;
    private final String baseUrl;

    /**
     * 1タイル数百KBあり、3秒では足りないことがあるので専用のタイムアウトを持つ。
     * 結果は ShelterService 側で長時間キャッシュするので、遅いのは初回だけ。
     */
    public GsiShelterClient(ObjectMapper objectMapper,
                            @Value("${app.gsi.shelter-tile-url}") String baseUrl,
                            @Value("${app.gsi.timeout-ms:8000}") int timeoutMs) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(timeoutMs);
        factory.setReadTimeout(timeoutMs);
        this.restClient = RestClient.builder()
                .requestFactory(factory)
                .defaultHeader("User-Agent", "SafeGuardJapan/1.0 (school project)")
                .build();
        this.objectMapper = objectMapper;
        this.baseUrl = baseUrl;
    }

    /**
     * 1タイル分の避難場所を返す。避難場所の無いタイル（海上など）は 404 なので空リスト。
     *
     * @throws RestClientException 通信失敗・タイムアウト時
     */
    public List<Shelter> fetchTile(String layer, int z, int x, int y) {
        byte[] body;
        try {
            // Content-Type が application/octet-stream で返るので、バイト列で受けて自分で JSON にする
            body = restClient.get()
                    .uri(baseUrl + "/{layer}/{z}/{x}/{y}.geojson", layer, z, x, y)
                    .retrieve()
                    .body(byte[].class);
        } catch (HttpClientErrorException e) {
            if (e.getStatusCode() == HttpStatus.NOT_FOUND) {
                return List.of();
            }
            throw e;
        }
        JsonNode root;
        try {
            root = body == null ? null : objectMapper.readTree(body);
        } catch (IOException e) {
            throw new RestClientException("GSI tile is not valid JSON", e);
        }
        List<Shelter> result = new ArrayList<>();
        if (root == null || !root.path("features").isArray()) {
            return result;
        }
        for (JsonNode f : root.get("features")) {
            Shelter s = toShelter(f);
            if (s != null) {
                result.add(s);
            }
        }
        return result;
    }

    static Shelter toShelter(JsonNode f) {
        JsonNode coords = f.path("geometry").path("coordinates");
        JsonNode p = f.path("properties");
        String name = p.path("name").asText("");
        if (!coords.isArray() || coords.size() < 2 || name.isBlank()) {
            return null;
        }
        BigDecimal lon = coords.get(0).decimalValue();
        BigDecimal lat = coords.get(1).decimalValue();
        return new Shelter(
                stableId(name, lat, lon),
                name,
                null, // 英語名はデータに無い
                p.path("address").asText(""),
                lat,
                lon,
                flag(p, 4),
                flag(p, 5),
                flag(p, 1) || flag(p, 7),
                null); // 収容人数はデータに無い
    }

    /**
     * データに ID が無いので、名前と座標から作る。どのレイヤー・タイルから読んでも同じ値になる。
     * JS の数値で正確に扱えるよう 53bit に収め、DB のサンプル（1始まりの連番）とも重ならない大きさにする。
     */
    static long stableId(String name, BigDecimal lat, BigDecimal lon) {
        String key = name + "|" + lat.toPlainString() + "|" + lon.toPlainString();
        long bits = UUID.nameUUIDFromBytes(key.getBytes(StandardCharsets.UTF_8)).getMostSignificantBits();
        return (bits & 0x0F_FFFF_FFFF_FFFFL) | 0x10_0000_0000_0000L;
    }

    private static boolean flag(JsonNode p, int n) {
        return p.path("disaster" + n).asInt(0) == 1;
    }
}
