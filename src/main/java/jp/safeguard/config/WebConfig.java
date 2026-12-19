package jp.safeguard.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.LocaleResolver;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import org.springframework.web.servlet.resource.VersionResourceResolver;

import java.util.concurrent.TimeUnit;
import org.springframework.http.CacheControl;

@Configuration
public class WebConfig implements WebMvcConfigurer {

    /** Bean 名は "localeResolver" でなければ DispatcherServlet に使われない。 */
    @Bean(name = "localeResolver")
    public LocaleResolver localeResolver() {
        return new LangLocaleResolver();
    }

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        // Service Worker は常に最新を取りに行かせる（キャッシュ更新が止まる事故を防ぐ）
        registry.addResourceHandler("/sw.js")
                .addResourceLocations("classpath:/static/")
                .setCacheControl(CacheControl.noCache());
        // CSS・JS・画像・動画: テンプレートの @{...} が内容ハッシュ付きの URL（/js/app-<hash>.js）になる。
        // 中身が変われば URL も変わるので、1日キャッシュしても更新がすぐ反映される。
        for (String dir : new String[] {"css", "js", "img", "video"}) {
            registry.addResourceHandler("/" + dir + "/**")
                    .addResourceLocations("classpath:/static/" + dir + "/")
                    .setCacheControl(CacheControl.maxAge(1, TimeUnit.DAYS))
                    .resourceChain(true)
                    .addResolver(new VersionResourceResolver().addContentVersionStrategy("/**"));
        }
        // ライブラリとデータはほとんど変わらないので、そのまま1日キャッシュ
        for (String dir : new String[] {"vendor", "data"}) {
            registry.addResourceHandler("/" + dir + "/**")
                    .addResourceLocations("classpath:/static/" + dir + "/")
                    .setCacheControl(CacheControl.maxAge(1, TimeUnit.DAYS));
        }
    }
}
