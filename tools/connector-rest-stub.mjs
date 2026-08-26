// Throwaway REST source used by tools/connector-pg-acceptance.mjs to prove the rest-api poll
// path end to end. Requires `Authorization: Bearer reader_pw` (the SOURCE_PG acceptance secret);
// any other/missing token answers 401. Listens on 0.0.0.0:8080 inside the backend network only.

import { createServer } from "node:http";

const ROWS = [
  { id: "1", name: "ООО Альфа Трейд", inn: "7707083893" },
  { id: "2", name: "ООО Бета Логистика", inn: "7707083894" },
  { id: "3", name: "ООО Гамма Снаб", inn: "7707083895" },
  { id: "4", name: "ООО Дельта Сервис", inn: "7707083896" },
];

const server = createServer((request, response) => {
  const auth = request.headers["authorization"] ?? "";
  if (auth !== "Bearer reader_pw") {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  const url = new URL(request.url, "http://rest-stub:8080");
  if (request.method !== "GET" || url.pathname !== "/counterparties") {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
    return;
  }
  const page = Number(url.searchParams.get("page") ?? "1");
  let body;
  if (page === 1) {
    body = { items: ROWS.slice(0, 3), nextPage: "/counterparties?page=2" };
  } else if (page === 2) {
    body = { items: ROWS.slice(3), nextPage: null };
  } else {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
});

server.listen(8080, "0.0.0.0", () => {
  process.stderr.write("[rest-stub] listening on :8080\n");
});
