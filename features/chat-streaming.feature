@P0 @chat
Feature: Streaming messages in a chat session

  As a user, after I send a message,
  I should see the AI assistant's reply appear progressively in a streaming fashion,
  including text, reasoning, tool call results, and inline images.

  Background:
    Given the user has opened the app (http://localhost:1212)
    And the user has configured at least one working AI model

  # ============================================
  #  Basic text streaming response
  # ============================================

  @CHAT-STREAM-001
  Scenario: Send a text message and receive a streaming reply
    Given the user created a new chat session in the session list
    When the user types "Hello, please introduce yourself" in the input box (placeholder: "Type your question here...")
    And the user clicks the send button or presses Enter
    Then the user message bubble should appear in the message list, showing "Hello, please introduce yourself"
    And a loading indicator (Loader spinner animation) should appear in the assistant message area
    And the assistant message text should grow progressively instead of appearing all at once
    And after the streaming response completes, the loading indicator should disappear
    And the assistant message should contain the fully rendered Markdown text

  @CHAT-STREAM-002
  Scenario: Stop generation during a streaming response
    Given the user has sent a message and the assistant is streaming a reply
    When the user clicks the stop button (near the loading indicator in the assistant message area)
    Then streaming generation should stop immediately
    And the partially received text should remain visible
    And the loading indicator should disappear

  # ============================================
  #  Reasoning/Thinking
  # ============================================

  @CHAT-STREAM-003
  Scenario: Show the model's reasoning process
    Given the user's model supports reasoning output (e.g. Claude/DeepSeek models with thinking)
    When the user sends a message requiring complex reasoning, e.g. "Which is larger, 9.11 or 9.8? Think carefully"
    Then a reasoning area should appear in the assistant message (ReasoningContentUI component, a collapsible block)
    And the reasoning area should display the reasoning text
    And the reasoning area should show the reasoning duration
    And after reasoning completes, the final text answer should appear below it

  @CHAT-STREAM-004
  Scenario: Collapse and expand the reasoning area
    Given the assistant message contains a reasoning area
    When the user clicks the collapse button of the reasoning area
    Then the reasoning text should be collapsed and hidden
    When the user clicks the reasoning area again
    Then the reasoning text should expand again

  # ============================================
  #  Tool Call
  # ============================================

  @CHAT-STREAM-005
  Scenario: Show a web search tool call process
    Given the user has enabled Web Browsing
    And the user's model supports tool calls
    When the user sends a message needing real-time information, e.g. "What is the weather in Beijing today"
    Then a tool call part should appear in the assistant message (ToolCallPartUI)
    And the tool call part should first show the "call" state (calling)
    And after the call completes it should update to the "result" state and show the search results
    And the final text answer should be generated based on the search results

  @CHAT-STREAM-006
  Scenario: Show an error state when a tool call fails
    Given the user has enabled Web Browsing
    And the network connection fails or the tool call fails
    When the user sends a message requiring a tool call
    Then the tool call part should show the "error" state
    And it should contain an error message description

  # ============================================
  #  Inline images (model-returned images)
  # ============================================

  @CHAT-STREAM-007
  Scenario: Show an inline image returned by the model
    Given the user's model supports returning images in a streaming response (e.g. Gemini image generation)
    When the user sends an image request like "Draw a cat"
    Then an image element should appear in the assistant message
    And the image should load and display correctly (not a broken image icon)
    And clicking the image should open an enlarged view (PhotoSwipe gallery)

  # ============================================
  #  Message actions
  # ============================================

  @CHAT-STREAM-008
  Scenario: Regenerate the assistant reply
    Given the assistant has completed a reply
    When the user hovers the assistant message and clicks the "Reply Again" button
    Then a new branch (fork) should be created
    And the assistant should regenerate the reply
    And the new reply should be displayed in a streaming fashion

  @CHAT-STREAM-009
  Scenario: Copy the assistant reply content
    Given the assistant has completed a reply
    When the user hovers the assistant message and clicks the "copy" button
    Then a "copied to clipboard" hint should be displayed
    And the clipboard should contain the plain text of the assistant reply

  @CHAT-STREAM-010
  Scenario: Delete a message
    Given the session has at least one user message and one assistant message
    When the user clicks the message's more-actions menu (three-dot icon)
    And selects the "delete" option and confirms
    Then the message should be removed from the session
    And the message list should update immediately