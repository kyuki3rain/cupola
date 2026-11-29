---
kind: catalog
method: 1
id: catalog-{{component}}-{{area}}
component: {{component}}
area: {{area}}                  # omitted when started without an area: the survey proposes areas and catalogs the first
filed: {{YYYY-MM-DD}}
filed-by: cupola-catalog
---

<!--
A catalog spec records what an area does now; it changes no behavior. The entries themselves go into
the catalog's <area>.md (in `<paths.behavior>/<component>/`) in the same change; this document only states the scope and the area proposal.
-->

# Catalog {{component}} / {{area}}

## Why now

{{One line: what prompted it — a human's request, or a problem cupola-intake found in this uncataloged area (<case or report>).}}

## Areas

<!-- Written by the survey. One line per proposed area of the component: name, and what users do there.
     The area cataloged by this spec is marked; the others are listed for later `cupola-catalog` runs. -->
- **{{area}}** — {{what users do in this area}} (this spec)
- {{area}} — {{what users do in this area}}

## Scope

<!-- precise: what the survey covers, by path or interface; what it leaves out and why -->
- covers: {{paths, endpoints, commands}}
- leaves out: {{paths, with reason}}
