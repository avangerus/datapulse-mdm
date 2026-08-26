plugins {
  `java-library`
}

dependencies {
  api(project(":backend:kernel"))
  implementation("com.fasterxml.jackson.core:jackson-databind:2.19.2")
  runtimeOnly("com.github.mwiede:jsch:0.2.22")
  runtimeOnly("io.minio:minio:8.5.17")
  // SMB/CIFS pull transport (SMBJ); loaded reflectively, so the JPMS descriptor stays stable.
  runtimeOnly("com.hierynomus:smbj:0.14.0")
  // The PostgreSQL driver is only needed at runtime; the transport talks to it through java.sql.
  runtimeOnly("org.postgresql:postgresql:42.7.12")
  // MS SQL Server (JDBC pull and consumer JDBC-write) is loaded the same way, through java.sql.
  runtimeOnly("com.microsoft.sqlserver:mssql-jdbc:13.4.0.jre11")
}
