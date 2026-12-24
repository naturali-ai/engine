/**
 * The action an unrestricted credential's `system_tags` write on each tagged
 * resource is authorized as: its `system-tags` routes and the `system_tags`
 * of its create and update bodies (`readBodySystemTags`).
 */
export const SYSTEM_TAG_ACTIONS = {
  actor: 'actors:UpdateActorSystemTags',
  collection_item: 'collections:UpdateCollectionItemSystemTags',
  conversation: 'conversations:UpdateConversationSystemTags',
  document: 'documents:UpdateDocumentSystemTags',
  file: 'files:UpdateFileSystemTags',
  memory: 'memories:UpdateMemorySystemTags',
  memory_store: 'memories:UpdateMemoryStoreSystemTags',
  session: 'agents:UpdateSessionSystemTags',
  task: 'tasks:UpdateTaskSystemTags',
  workflow: 'workflows:UpdateWorkflowSystemTags',
} as const;
