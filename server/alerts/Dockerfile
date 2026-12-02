# Сборка: docker build -t tvx-alerts .
FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /alerts . && mkdir /data

# В итоговом образе только сам сервер: без оболочки и пакетов, запуск не от root
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /alerts /alerts
COPY --from=build --chown=65532:65532 /data /data
ENV DATA_DIR=/data LISTEN=:8080
VOLUME /data
EXPOSE 8080
USER nonroot
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["/alerts", "healthcheck"]
ENTRYPOINT ["/alerts"]
