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
  implementation("org.springframework.boot:spring-boot-starter-actuator")
  // P2-I4: materialises the already-exposed /actuator/prometheus endpoint (version from the BOM).
  implementation("io.micrometer:micrometer-registry-prometheus")
  implementation("org.springframework.boot:spring-boot-starter-web")
  implementation("org.springframework.boot:spring-boot-starter-validation")
  implementation("org.springframework.boot:spring-boot-starter-security")
  implementation("org.springframework.boot:spring-boot-starter-oauth2-resource-server")
  runtimeOnly("org.postgresql:postgresql:42.7.4")
  testImplementation("org.springframework.boot:spring-boot-starter-test")
  testImplementation("org.springframework.boot:spring-boot-starter-webmvc-test")
  testImplementation("org.springframework.security:spring-security-test")
}
