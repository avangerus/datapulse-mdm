plugins { `java-library` }
dependencies {
  api(project(":backend:kernel"))
  api(project(":backend:control-plane"))
  api(project(":backend:identity"))
  api(project(":backend:master-data"))
}

