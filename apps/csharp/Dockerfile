# syntax=docker/dockerfile:1
# ---- build ---------------------------------------------------------------
# Base images pinned by version tag and digest (reproducible builds).
FROM mcr.microsoft.com/dotnet/sdk:10.0.404-noble@sha256:cf3f65c82e25016f002204a1940137934f5a368b4fa7084b6b744b08a4832eff AS build
WORKDIR /src

# Restore first (cached layer); the lock file is enforced.
COPY SocialApi.csproj packages.lock.json ./
RUN dotnet restore --locked-mode

COPY . .
# TARGETARCH is set by BuildKit (amd64 | arm64).
ARG TARGETARCH
RUN dotnet publish SocialApi.csproj -c Release --no-restore -o /app /p:UseAppHost=false \
 # keep only the glibc Linux native assets of the target CPU (Skia ships ~450 MB for all platforms)
 && case "$TARGETARCH" in arm64) keep=linux-arm64 ;; *) keep=linux-x64 ;; esac \
 && find /app/runtimes -mindepth 1 -maxdepth 1 ! -name "$keep" -exec rm -rf {} +

# ---- runtime -------------------------------------------------------------
# Chiseled Ubuntu image: no shell, no package manager, non-root user "app" by default.
FROM mcr.microsoft.com/dotnet/aspnet:10.0.15-noble-chiseled@sha256:9ff147edbb811d8943cef69d05ede5b54f1420e90e3485e2a09150b7ebc0a832 AS runtime
WORKDIR /app

ENV ASPNETCORE_HTTP_PORTS=8080

COPY --from=build /app ./

USER $APP_UID
EXPOSE 8080
ENTRYPOINT ["dotnet", "SocialApi.dll"]
