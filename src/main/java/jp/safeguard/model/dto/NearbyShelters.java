package jp.safeguard.model.dto;

import java.util.List;

/**
 * 周辺避難所の検索結果とデータの出どころ。
 *
 * @param source gsi（国土地理院の全国データ）/ sample（国土地理院に繋がらないときの同梱サンプル）
 */
public record NearbyShelters(String source, List<ShelterResult> shelters) {

    public static final String SOURCE_GSI = "gsi";
    public static final String SOURCE_SAMPLE = "sample";
}
