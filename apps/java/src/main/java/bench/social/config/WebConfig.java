package bench.social.config;

import bench.social.error.JsonErrorReportValve;
import bench.social.security.AuthInterceptor;
import com.fasterxml.jackson.core.util.JsonRecyclerPools;
import org.apache.catalina.Container;
import org.apache.catalina.Valve;
import org.apache.catalina.core.StandardHost;
import org.apache.catalina.valves.ErrorReportValve;
import org.springframework.boot.autoconfigure.jackson.Jackson2ObjectMapperBuilderCustomizer;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.http.MediaType;
import org.springframework.web.servlet.config.annotation.ContentNegotiationConfigurer;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration(proxyBeanMethods = false)
public class WebConfig implements WebMvcConfigurer {

    private final AuthInterceptor auth;

    public WebConfig(AuthInterceptor auth) {
        this.auth = auth;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(auth);
    }

    /**
     * The API always answers JSON (or the explicit image / PDF type a handler sets). Ignoring the
     * Accept header avoids a 406/400 for clients that send, for example, {@code Accept: text/html}.
     */
    @Override
    public void configureContentNegotiation(ContentNegotiationConfigurer c) {
        c.ignoreAcceptHeader(true).defaultContentType(MediaType.APPLICATION_JSON);
    }

    /**
     * Jackson's default buffer recycler pool is thread-local. Every request runs on a new virtual
     * thread, so a thread-local pool never reuses a buffer. A small shared bounded pool does.
     */
    @Bean // static: must not depend on this WebMvcConfigurer instance (its interceptor needs the ObjectMapper)
    static Jackson2ObjectMapperBuilderCustomizer jacksonRecyclerPool() {
        return b -> b.postConfigurer(m -> m.getFactory().setRecyclerPool(JsonRecyclerPools.newBoundedPool(256)));
    }

    /**
     * Errors that Tomcat answers itself, before Spring MVC (malformed request line or header, bad
     * URI encoding), go through the host's ErrorReportValve, which writes an HTML page. Replace it
     * with one that writes the SPEC error body. Ordered last, so its context customizer runs after
     * the one Spring Boot uses to add its own ErrorReportValve, and can remove that valve.
     */
    @Bean
    static WebServerFactoryCustomizer<TomcatServletWebServerFactory> jsonErrorReportValve() {
        return new JsonErrorValveCustomizer();
    }

    private static final class JsonErrorValveCustomizer
            implements WebServerFactoryCustomizer<TomcatServletWebServerFactory>, Ordered {

            @Override
            public int getOrder() {
                return Ordered.LOWEST_PRECEDENCE;
            }

            @Override
            public void customize(TomcatServletWebServerFactory factory) {
                factory.addContextCustomizers(context -> {
                    Container parent = context.getParent();
                    if (parent instanceof StandardHost host) {
                        host.setErrorReportValveClass(JsonErrorReportValve.class.getName());
                    }
                    if (parent != null) {
                        for (Valve v : parent.getPipeline().getValves()) {
                            if (v instanceof ErrorReportValve && !(v instanceof JsonErrorReportValve)) {
                                parent.getPipeline().removeValve(v);
                            }
                        }
                        parent.getPipeline().addValve(new JsonErrorReportValve());
                    }
                });
            }
    }
}
