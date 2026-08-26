plugins {
  java
  id("org.springframework.boot") version "4.1.0"
}

dependencies {
  implementation(platform("org.springframework.boot:spring-boot-dependencies:4.1.0"))
  implementation(project(":backend:kernel"))
  implementation(project(":backend:control-plane"))
  implementation(project(":backend:source-data"))
  implementation(project(":backend:identity"))
  implementation(project(":backend:master-data"))
  implementation(project(":backend:governance"))
  implementation(project(":backend:delivery"))
  implementation(project(":backend:persistence"))
  implementation(project(":backend:integrations"))
  implementation(project(":backend:connectors"))
  implementation("org.springframework.boot:spring-boot-starter-actuator")
  // P2-I4: materialises the already-exposed /actuator/prometheus endpoint (version from the BOM).
  implementation("io.micrometer:micrometer-registry-prometheus")
  implementation("org.springframework.boot:spring-boot-starter-web")
  implementation("com.fasterxml.jackson.core:jackson-databind")
  implementation("org.springframework.boot:spring-boot-starter-validation")
  implementation("org.springframework.boot:spring-boot-starter-security")
  implementation("org.springframework.boot:spring-boot-starter-oauth2-resource-server")
  // P2-I5: raised from 42.7.4 on proven need, not on principle. The certification's OSV lookup
  // reported GHSA-j92g-9f8w-j867 (HIGH) against the shipped driver — a silent channel-binding
  // authentication downgrade affecting 42.7.4 up to (excluding) 42.7.12. This is a patch-level
  // bump of one runtime driver, not a framework upgrade.
  runtimeOnly("org.postgresql:postgresql:42.7.13")
  runtimeOnly("com.microsoft.sqlserver:mssql-jdbc:12.8.1.jre11")
  runtimeOnly("com.github.mwiede:jsch:0.2.22")
  runtimeOnly("io.minio:minio:8.5.17")
  runtimeOnly("com.hierynomus:smbj:0.14.0")
  testImplementation("org.springframework.boot:spring-boot-starter-test")
  testImplementation("org.springframework.boot:spring-boot-starter-webmvc-test")
  testImplementation("org.springframework.security:spring-security-test")
}
