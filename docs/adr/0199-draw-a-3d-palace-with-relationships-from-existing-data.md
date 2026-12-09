---
status: accepted
---

# Draw a 3D palace with relationships derived from existing data

On 2026-12-10 the user asked to keep the palace map as it is, add a 3D version that uses at most
Three.js, and show whatever relationships between Memories the current data reveals.

Decision:

- The 3D palace is a third view of 宫殿地图 (`#/map?view=3d`); the floor plan and the semantic star
  map are unchanged. The Global hall stands in the middle of a courtyard and every Project hall faces
  it from a ring around it. A Memory is a block colored by category whose height grows with the
  logarithm of its injections; never-injected Memories lie flat as paving.
- Three.js is the only new dependency, pinned like the others. The dashboard serves two files of
  the installed package, `/vendor/three/three.module.js` and `/vendor/three/three.core.js`, from a
  fixed list in the server; nothing else under `node_modules` is reachable, and the static web root
  is unchanged. Copying minified files into `web/` would put about 2 MB of third-party code in the
  repository and leave its version outside the lockfile. The camera controls are written here
  rather than taken from Three.js addons, which import the bare specifier `three` and so would need
  an inline import map that the CSP forbids. The view module loads only when the view is opened.
- `GET /api/map/relations` derives every relationship from data MemStore already keeps, with no
  model call and no writes:
  - semantic ones from the active retrieval index's vectors: duplicates (cosine ≥ 0.95 and within
    each other's three nearest), echoes (different halls, ≥ 0.92, mutual top three, not both
    Human-authored), themes (connected components of mutual top-five neighbors ≥ 0.925, at least
    three Memories) and each Memory's five nearest neighbors;
  - usage ones from retrieval receipts: pairs selected for the same user prompt at least twice
    (session starts inject the same set every time and are left out), the hubs among them, and
    Memories never injected 30 days after they were written.
- Thresholds are set for the E5 embeddings in use, where unrelated texts still score about 0.85,
  and were checked on the live corpus (583 Memories): 15 duplicate pairs, nearly all real; echoes
  between short Human-authored rules matched their form, not their content, which is why such pairs
  are excluded; 34 themes, 7 across halls. Every semantic rule also requires mutual nearest-neighbor
  rank, since an absolute threshold alone links texts that only share their form.
- The pairwise pass is O(n²) over the vectors (about 0.1 s at 583 Memories), cached per index
  revision and set of Memories like the star map's layout, and skipped above 3,000 Memories.

Consequences: the relationships are suggestions for the user to read, not facts MemStore acts on;
nothing merges, archives or rescopes a Memory because of them. They are not stored in
`memory_relationships`, which stays reserved for explicit relationships.
