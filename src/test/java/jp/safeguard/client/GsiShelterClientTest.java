package jp.safeguard.client;

import com.fasterxml.jackson.databind.ObjectMapper;
import jp.safeguard.model.entity.Shelter;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;

import static org.assertj.core.api.Assertions.assertThat;

class GsiShelterClientTest {

    private final ObjectMapper om = new ObjectMapper();

    @Test
    void 地物を避難所に変換する_洪水は内水氾濫も含む() throws Exception {
        Shelter s = GsiShelterClient.toShelter(om.readTree("""
                {"type":"Feature","geometry":{"type":"Point","coordinates":[139.777247,35.633986]},
                 "properties":{"name":"お台場学園港陽小・中学校","address":"東京都港区台場1-1-5",
                               "disaster4":1,"disaster7":1}}"""));

        assertThat(s.getNameJa()).isEqualTo("お台場学園港陽小・中学校");
        assertThat(s.getAddress()).isEqualTo("東京都港区台場1-1-5");
        assertThat(s.getLatitude()).isEqualByComparingTo("35.633986");
        assertThat(s.getLongitude()).isEqualByComparingTo("139.777247");
        assertThat(s.getEarthquake()).isTrue();
        assertThat(s.getTsunami()).isFalse();
        assertThat(s.getFlood()).isTrue();
        assertThat(s.getCapacity()).isNull();
    }

    @Test
    void 名前の無い地物は捨てる() throws Exception {
        assertThat(GsiShelterClient.toShelter(om.readTree("""
                {"geometry":{"coordinates":[139.7,35.6]},"properties":{"name":""}}"""))).isNull();
    }

    @Test
    void IDは名前と座標で決まりJSで安全な大きさ() {
        long a = GsiShelterClient.stableId("公園", new BigDecimal("35.1"), new BigDecimal("139.1"));
        long b = GsiShelterClient.stableId("公園", new BigDecimal("35.1"), new BigDecimal("139.1"));
        long c = GsiShelterClient.stableId("公園", new BigDecimal("35.2"), new BigDecimal("139.1"));

        assertThat(a).isEqualTo(b).isNotEqualTo(c);
        assertThat(a).isGreaterThanOrEqualTo(1L << 52).isLessThan(1L << 53);
    }
}
