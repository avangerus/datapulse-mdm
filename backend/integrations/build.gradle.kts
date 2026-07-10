plugins { `java-library` }
dependencies {
  api(project(":backend:kernel"))
  api(project(":backend:control-plane"))
  api(project(":backend:source-data"))
  api(project(":backend:master-data"))
  api(project(":backend:delivery"))
}

