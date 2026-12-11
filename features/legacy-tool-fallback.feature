@P1 @tool-fallback
Feature: Legacy tool fallback (models without tool calling support)

  As a user, when I use a model that does not support tool calls,
  after enabling the knowledge base or web browsing,
  the app should automatically perform a search fallback via prompt engineering,
  and the UI should show search results being injected into the reply.

  Background:
    Given the user has opened the app (http://localhost:1212)

  # ============================================
  #  Knowledge base fallback
  # ============================================

  @FALLBACK-001
  Scenario: A model without tool support can still use the knowledge base
    Given the user configured a model without function calling support (e.g. some OpenAI-compatible local models)
    And the user created a knowledge base and uploaded documents
    And the user associated that knowledge base in the session settings
    When the user sends a question related to the knowledge base documents
    Then a tool call part should appear in the assistant message (ToolCallPartUI)
    And the tool name of the tool call part should be "knowledge_base" with the command "search"
    And the state should be "result"
    And the assistant's text reply should contain information based on the knowledge base content

  @FALLBACK-002
  Scenario: Reply normally when the knowledge base fallback search finds nothing
    Given the user configured a model without tool support and associated a knowledge base
    When the user sends a question completely unrelated to the knowledge base
    Then the assistant should reply normally
    And no empty tool call part should appear
    And no error should appear

  # ============================================
  #  Web browsing fallback
  # ============================================

  @FALLBACK-003
  Scenario: A model without tool support can still use web search
    Given the user configured a model without function calling support
    And the user enabled Web Browsing
    When the user sends a question needing real-time information, e.g. "What date is the 2025 Spring Festival"
    Then a tool call part should appear in the assistant message
    And the tool name of the tool call part should be "web_search"
    And the state should be "result"
    And the assistant's reply should contain information from the search results

  # ============================================
  #  Combined fallback (knowledge base and web browsing both unsupported)
  # ============================================

  @FALLBACK-004
  Scenario: Fallback with both knowledge base and web browsing enabled
    Given the user configured a model without tool support
    And the user enabled both the knowledge base and web browsing
    When the user sends a question
    Then the app should automatically decide whether to use knowledge base search or web search
    And a tool call part of the corresponding type should appear in the assistant message
    And the reply content should contain the relevant information found by the search