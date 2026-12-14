if ('serveBasicChatStorage' in window) {
  void import('./app/basic-chat-storage-host')
} else {
  void import('./index')
}
