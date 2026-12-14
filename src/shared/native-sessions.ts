export const NATIVE_SESSION_ARGUMENT = '--lumina-native-sessions'
export const NATIVE_SESSION_CALL = 'native-sessions:call'
export const NATIVE_SESSION_EVENT = 'native-sessions:event'

export const sessionRowMethods = [
  'initialize',
  'readSnapshot',
  'readThreadsPage',
  'readMessages',
  'writeRows',
  'applyDiff',
  'deleteRows',
  'hasRows',
  'getRevision',
  'listSessionIds',
  'findMessagesByStatus',
  'readCommit',
  'readExportCommit',
  'readThread',
  'prefetchThreadLinks',
  'readTranscriptWindow',
  'readBranchPreview',
  'readBranchMessagesPage',
  'readMessageMetadata',
  'readMessageRelationsPage',
  'readThreadState',
  'readThreadSummariesPage',
  'readTokenCache',
  'acceptTokenCache',
  'readTextTokenResults',
  'acceptTextTokenResults',
  'disposeImportRows',
] as const

export const sessionMetaMethods = [
  'initialize',
  'create',
  'createMany',
  'update',
  'getById',
  'delete',
  'deleteMany',
  'getAll',
  'getAllIncludingHidden',
  'getArchived',
  'getArchivedPage',
  'getPage',
  'getTotal',
  'getAllTotal',
  'getArchivedTotal',
  'clear',
] as const

export const sessionRecordMethods = ['getRecord', 'setRecord', 'removeRecord', 'listIds'] as const
