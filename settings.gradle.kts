rootProject.name = "datapulse-mdm"

include(
  "backend:kernel",
  "backend:control-plane",
  "backend:source-data",
  "backend:identity",
  "backend:master-data",
  "backend:governance",
  "backend:delivery",
  "backend:persistence",
  "backend:integrations",
  "backend:connectors",
  "backend:application"
)
