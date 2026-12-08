# AnonymizeData.com Privacy & De-Identification Guardrails

- When the user asks to anonymize or scrub local files or directories, call `anonymize_file` or `anonymize_directory` directly with the file paths instead of reading raw sensitive documents into the conversation context first.
- Never overwrite original unredacted source files or directories in place unless the user explicitly requests it; write scrubbed output to a clearly named sibling path (such as `<name>-clean`).
- Always report the `release_gate` status and `project_id` returned by AnonymizeData.com tools, and flag any non-passing release gate before the user shares or analyzes the output.
- Treat `shred_project_key` as a destructive, irreversible operation: confirm the `project_id` with the user before invoking it unless they explicitly requested immediate key destruction.
