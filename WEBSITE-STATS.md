# Website handoff: live match stats

Target: the match website repository, `prabhananda-cup-4th-edition` (not edited by this work).

## What this app now writes

For each match, the broadcast app writes to Firebase:

- `matches/<id>`: `homeScore`, `awayScore`, `status`
- `matches/<id>/stats`: `possession`, `shots`, `shotsOnTarget`, `fouls`, `corners`, each stored as `[home, away]`

## What the website needs

1. **`src/types.ts`**: add `shotsOnTarget` and `corners` to the match stats type, next to `possession`, `shots`, `fouls`.
2. **`src/firebaseTransform.ts`**: read `shotsOnTarget` and `corners` from `stats/` and map them. Do not drop them.
3. **`src/components/LiveMatch.tsx`**: show the live stats (possession, shots, shots on target, fouls, corners) from `stats/`.
4. **`src/components/MatchDetailsModal.tsx`**: stop showing made-up default stats. Show a value only when it exists in the data, otherwise show a dash or "not available".
5. **`MatchesTab` admin save**: when saving a match from the admin tab, do not overwrite the live `stats/` fields. Write only the fields the admin edits, so the broadcast's live values survive.
