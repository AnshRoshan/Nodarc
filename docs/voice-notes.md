# Voice notes in conversations

Select the microphone in an open group chat or DM to request microphone
access. You can discard the request or recording. Returning to the app after
hiding it does not resume an old request. Each note is limited to two minutes
and 8 MiB of retained audio; hitting a limit discards the note instead of
uploading it automatically.

**Finish and attach voice note** uploads to the selected conversation and
stages the note in your composer. **Send** is a separate action. Discarding,
losing conversation access, a device interruption, hiding the document, or leaving the page
stops local capture. Restoring a cached page does not resume an old recording
or restart an interrupted upload. A late permission grant releases its stream without
starting another recording. A request already submitted after explicit
confirmation may have reached the server even if its client aborts; cancelling
does not promise to recall bytes already accepted.

This is not a live call. A future huddle needs explicit join and mic consent
for each participant, current room membership checks, visible mute/leave
controls, termination on revocation and network loss, clear peer IP disclosure
where relevant, and real browser-to-browser media validation. No huddle,
automatic relay, recording of other participants or peer-connectivity
guarantee is implied by voice-note capture.
