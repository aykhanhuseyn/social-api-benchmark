# syntax=docker/dockerfile:1
# Base images are pinned by digest (reproducible builds). Tags are kept for readability:
#   build:   Maven 3.10.2, Temurin JDK 25.0.5.1+2 (Ubuntu 26.04)
#   runtime: Temurin JRE 25.0.5.1+2 (Ubuntu 26.04)
# ---------------------------------------------------------------- build
FROM maven:3-eclipse-temurin-25@sha256:b4410cb65ff3657c711920266bb61a6aa66604e844a60de1524410bf90c30a3e AS build
WORKDIR /src
COPY pom.xml .
# Resolve dependencies in their own layer (and keep ~/.m2 in a BuildKit cache).
RUN --mount=type=cache,target=/root/.m2 mvn -B -q -DskipTests dependency:resolve dependency:resolve-plugins
COPY src ./src
RUN --mount=type=cache,target=/root/.m2 mvn -B -q -DskipTests package \
 && java -Djarmode=tools -jar target/app.jar extract --layers --launcher --destination /extracted

# ---------------------------------------------------------------- runtime
FROM eclipse-temurin:25-jre@sha256:9d77fb5aea608a432ba5d27f56955e785b8f7f2f646672f702d1c662d4de556c
# Fewer glibc malloc arenas: bounds native memory growth from many threads inside the 1 GiB limit.
ENV MALLOC_ARENA_MAX=2
RUN groupadd --system app && useradd --system --gid app --no-create-home --shell /usr/sbin/nologin app
WORKDIR /app
COPY --from=build /extracted/dependencies/ ./
COPY --from=build /extracted/spring-boot-loader/ ./
COPY --from=build /extracted/snapshot-dependencies/ ./
COPY --from=build /extracted/application/ ./
USER app
EXPOSE 8080
# JVM tuning for 2 vCPU / 1 GiB (see README). Extra flags can be added with JAVA_TOOL_OPTIONS.
ENTRYPOINT ["java", \
  "-XX:+UseG1GC", \
  "-XX:InitialRAMPercentage=60", \
  "-XX:MaxRAMPercentage=60", \
  "-XX:+AlwaysPreTouch", \
  "-XX:MaxMetaspaceSize=160m", \
  "-XX:ReservedCodeCacheSize=96m", \
  "-XX:MaxDirectMemorySize=64m", \
  "-Xss512k", \
  "-XX:+ExitOnOutOfMemoryError", \
  "--sun-misc-unsafe-memory-access=allow", \
  "-Djava.awt.headless=true", \
  "-Djava.security.egd=file:/dev/./urandom", \
  "-Dfile.encoding=UTF-8", \
  "org.springframework.boot.loader.launch.JarLauncher"]
