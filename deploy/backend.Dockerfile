FROM gradle:9.2.1-jdk25-alpine AS build
WORKDIR /workspace
COPY --chown=gradle:gradle . .
RUN chown gradle:gradle /workspace
USER 1000
RUN gradle --no-daemon :backend:application:bootJar

FROM eclipse-temurin:25.0.3_9-jre-alpine-3.23 AS runtime
RUN addgroup -g 10001 datapulse && adduser -D -H -u 10001 -G datapulse datapulse
WORKDIR /app
COPY --from=build --chown=10001:10001 /workspace/backend/application/build/libs/*.jar /app/application.jar
USER 10001
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-Djava.security.egd=file:/dev/urandom", "-jar", "/app/application.jar"]
