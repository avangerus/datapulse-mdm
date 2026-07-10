plugins { `java-library` }
dependencies {
  api(project(":backend:kernel"))
  implementation(project(":backend:control-plane"))
  implementation(project(":backend:source-data"))
  implementation(project(":backend:identity"))
  implementation(project(":backend:master-data"))
  implementation(project(":backend:governance"))
  implementation(project(":backend:delivery"))
}

