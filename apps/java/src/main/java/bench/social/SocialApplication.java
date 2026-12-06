package bench.social;

import javax.imageio.ImageIO;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class SocialApplication {

    public static void main(String[] args) {
        System.setProperty("java.awt.headless", "true");
        // ImageIO must not spool streams to temp files.
        ImageIO.setUseCache(false);
        SpringApplication.run(SocialApplication.class, args);
    }
}
