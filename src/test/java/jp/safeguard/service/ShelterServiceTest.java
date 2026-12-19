package jp.safeguard.service;

import jp.safeguard.client.GsiShelterClient;
import jp.safeguard.exception.ShelterNotFoundException;
import jp.safeguard.mapper.ShelterMapper;
import jp.safeguard.model.dto.NearbyShelters;
import jp.safeguard.model.dto.ShelterResult;
import jp.safeguard.model.entity.Shelter;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import org.springframework.web.client.ResourceAccessException;

/**
 * 単体テスト観点（詳細設計書 11章）: 正常系・境界値・異常系。
 */
class ShelterServiceTest {

    // 基準点: 大阪駅
    private static final double LAT = 34.7025;
    private static final double LON = 135.4959;

    private final ShelterMapper mapper = mock(ShelterMapper.class);
    private final GsiShelterClient gsi = mock(GsiShelterClient.class);
    private final ShelterService service = new ShelterService(mapper, gsi);

    private static Shelter shelter(long id, String name, double lat, double lon) {
        return new Shelter(id, name, name + " EN", "住所", BigDecimal.valueOf(lat), BigDecimal.valueOf(lon),
                true, false, false, 100);
    }

    /** どのレイヤー・タイルを要求されても同じ避難所を返す（重複はサービス側でまとめる） */
    private void gsiReturns(List<Shelter> shelters) {
        when(gsi.fetchTile(anyString(), anyInt(), anyInt(), anyInt())).thenReturn(shelters);
    }

    private List<ShelterResult> nearby(int radiusKm, String type, String lang) {
        return service.findNearby(LAT, LON, radiusKm, type, lang).shelters();
    }

    @Test
    void 距離の近い順に返す() {
        gsiReturns(List.of(
                shelter(1, "遠い", LAT + 0.02, LON),   // 約2.2km
                shelter(2, "近い", LAT + 0.005, LON),  // 約0.56km
                shelter(3, "中間", LAT + 0.01, LON))); // 約1.1km

        List<ShelterResult> result = nearby(3, null, "ja");

        assertThat(result).extracting(ShelterResult::id).containsExactly(2L, 3L, 1L);
        assertThat(result.get(0).name()).isEqualTo("近い");
    }

    @Test
    void 徒歩時間は分速80mで切り上げ_800mは10分() {
        assertThat(ShelterService.walkMinutes(800)).isEqualTo(10);
        assertThat(ShelterService.walkMinutes(801)).isEqualTo(11);
        assertThat(ShelterService.walkMinutes(1)).isEqualTo(1);
    }

    @Test
    void 半径外の避難所は除外する() {
        gsiReturns(List.of(
                shelter(1, "四角の角", LAT + 0.008, LON + 0.0095))); // 四角形内だが約1.25km

        assertThat(nearby(1, null, "ja")).isEmpty();
    }

    @Test
    void 最大件数に絞る() {
        List<Shelter> many = new ArrayList<>();
        for (int i = 1; i <= ShelterService.MAX_RESULTS + 5; i++) {
            many.add(shelter(i, "S" + i, LAT + i * 0.0001, LON));
        }
        gsiReturns(many);

        assertThat(nearby(20, null, "ja")).hasSize(ShelterService.MAX_RESULTS);
    }

    @Test
    void 結果0件なら空リスト() {
        gsiReturns(List.of());

        assertThat(nearby(3, "flood", "en")).isEmpty();
    }

    @Test
    void 英語では英語名_無ければ日本語名() {
        Shelter noEn = shelter(1, "名前", LAT, LON);
        noEn.setNameEn(null);
        gsiReturns(List.of(shelter(2, "公園", LAT, LON), noEn));

        List<ShelterResult> result = nearby(3, null, "en");

        assertThat(result).extracting(ShelterResult::name).containsExactlyInAnyOrder("公園 EN", "名前");
    }

    @Test
    void 存在しないIDは例外() {
        when(mapper.findById(99L)).thenReturn(null);

        assertThatThrownBy(() -> service.findById(99L)).isInstanceOf(ShelterNotFoundException.class);
    }

    @Test
    void 災害種別で絞り込む() {
        Shelter tsunami = shelter(1, "津波", LAT + 0.001, LON);
        tsunami.setEarthquake(false);
        tsunami.setTsunami(true);
        gsiReturns(List.of(tsunami, shelter(2, "地震", LAT + 0.002, LON)));

        assertThat(nearby(3, "tsunami", "ja")).extracting(ShelterResult::id).containsExactly(1L);
        assertThat(nearby(3, "earthquake", "ja")).extracting(ShelterResult::id).containsExactly(2L);
    }

    @Test
    void 国土地理院に繋がらなければ同梱サンプルを使う() {
        when(gsi.fetchTile(anyString(), anyInt(), anyInt(), anyInt())).thenThrow(new ResourceAccessException("timeout"));
        when(mapper.findInBox(anyDouble(), anyDouble(), anyDouble(), anyDouble(), any()))
                .thenReturn(List.of(shelter(1, "サンプル", LAT + 0.001, LON)));

        NearbyShelters result = service.findNearby(LAT, LON, 3, null, "ja");

        assertThat(result.source()).isEqualTo(NearbyShelters.SOURCE_SAMPLE);
        assertThat(result.shelters()).extracting(ShelterResult::name).containsExactly("サンプル");
    }

    @Test
    void 国土地理院から取れたらサンプルは使わない() {
        gsiReturns(List.of(shelter(1, "全国", LAT + 0.001, LON)));

        assertThat(service.findNearby(LAT, LON, 3, null, "ja").source()).isEqualTo(NearbyShelters.SOURCE_GSI);
        verify(mapper, never()).findInBox(anyDouble(), anyDouble(), anyDouble(), anyDouble(), any());
    }

    @Test
    void タイル番号_東京駅はズーム10で909_403() {
        assertThat(ShelterService.tileX(139.7671)).isEqualTo(909);
        assertThat(ShelterService.tileY(35.6812)).isEqualTo(403);
    }

    @Test
    void 取得済みの国土地理院データからIDで引ける() {
        Shelter s = shelter(1L << 52 | 7, "全国", LAT, LON);
        gsiReturns(List.of(s));
        nearby(3, null, "ja");

        assertThat(service.findById(s.getId()).getNameJa()).isEqualTo("全国");
    }
}
