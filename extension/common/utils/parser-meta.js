// Parser display helpers shared by the priority and lastfm settings components.
function getParserLabel(parser) {
  return parser?.title || (Array.isArray(parser?.domain) ? parser?.domain[0] : parser?.domain) || "";
}

function getParserDomains(parser) {
  const domains = Array.isArray(parser?.domain) ? parser.domain : [parser?.domain];
  return domains.filter((d) => typeof d === "string" && d);
}

function getPrimaryParserDomain(parser) {
  const first = Array.isArray(parser?.domain) ? parser.domain[0] : parser?.domain;
  return (first || "").replace(/^\*\./, "");
}
