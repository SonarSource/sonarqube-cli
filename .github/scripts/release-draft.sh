#!/usr/bin/env bash
# Manage draft GitHub releases across prepare-release-notes.yml and full-release.yml.
#
# Subcommands & required environment variables:
#   placeholder  Print the canonical generation-failure placeholder body.
#   prepare      GH_REPO, VERSION, BRANCH, GITHUB_OUTPUT; reads ./release-notes.md.
#   review       GH_REPO, VERSION, REVIEWED, GITHUB_OUTPUT; writes ./reviewed-release-notes.md.
#   publish      GH_REPO, RELEASED_VERSION, DRAFT_ID; reads ./reviewed-release-notes.md.
set -euo pipefail

PLACEHOLDER_MARKER="Release notes pending. Generation failed"
PLACEHOLDER_BODY="${PLACEHOLDER_MARKER} — please write them manually before running full-release.yml."

list_releases() {
  gh api --paginate --slurp "repos/$GH_REPO/releases?per_page=100"
}

find_draft() {
  # A draft can exist before its tag, so find it by its release record.
  list_releases | jq -ce --arg version "$VERSION" '
    [.[][] | select(.tag_name == $version)] |
    if length <= 1 and all(.[]; .draft) then . else error("Already published or ambiguous drafts for " + $version) end'
}

has_reviewable_notes() {
  jq -e --arg marker "$PLACEHOLDER_MARKER" \
    '(.[0].body // "") | test("\\S") and (contains($marker) | not)' <<< "$1" >/dev/null
}

file_has_reviewable_notes() {
  jq -en --rawfile body "$1" --arg marker "$PLACEHOLDER_MARKER" \
    '$body | test("\\S") and (contains($marker) | not)' >/dev/null
}

case "${1:-}" in
  placeholder)
    printf '%s\n' "$PLACEHOLDER_BODY"
    ;;
  prepare)
    matches=$(find_draft)
    url=$(jq -r '.[0].html_url // empty' <<< "$matches")
    if [[ -z "$url" ]]; then
      url=$(gh release create "$VERSION" --target "$BRANCH" --title "$VERSION" --notes-file release-notes.md --draft)
    elif ! has_reviewable_notes "$matches"; then
      if file_has_reviewable_notes release-notes.md; then
        id=$(jq -r '.[0].id' <<< "$matches")
        gh api -X PATCH "repos/$GH_REPO/releases/$id" -F body=@release-notes.md >/dev/null
        echo "Updated the empty or placeholder draft with the current candidate."
      else
        echo "Keeping the existing placeholder draft until generation succeeds or notes are written manually."
      fi
    else
      echo "Keeping the existing draft. The new candidate is in the release-notes artifact."
    fi
    echo "draft-url=$url" >> "$GITHUB_OUTPUT"
    ;;
  review)
    if [[ "$REVIEWED" != true ]]; then
      echo "::error::Review the draft and confirm it when starting Full release."
      exit 1
    fi
    matches=$(find_draft)
    if ! jq -e 'length == 1' <<< "$matches" >/dev/null || ! has_reviewable_notes "$matches"; then
      echo "::error::Prepare the draft and replace empty or placeholder notes before publishing."
      exit 1
    fi
    jq -jr '.[0].body' <<< "$matches" > reviewed-release-notes.md
    jq -r '"draft-id=" + (.[0].id | tostring)' <<< "$matches" >> "$GITHUB_OUTPUT"
    ;;
  publish)
    gh release edit "$RELEASED_VERSION" --notes-file reviewed-release-notes.md
    # A release can promote the draft in place. Preserve any subsequent human edits.
    if draft=$(gh api "repos/$GH_REPO/releases/$DRAFT_ID" 2>/dev/null); then
      if jq -e --rawfile reviewed reviewed-release-notes.md '.draft == true and .body == $reviewed' <<< "$draft" >/dev/null; then
        gh api -X DELETE "repos/$GH_REPO/releases/$DRAFT_ID"
      elif jq -e '.draft == true' <<< "$draft" >/dev/null; then
        echo "::warning::Draft release $DRAFT_ID was modified after review; keeping it to preserve later edits."
      fi
    fi
    ;;
  *) exit 2 ;;
esac
