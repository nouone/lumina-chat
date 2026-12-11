@P1 @storage
Feature: Image and Blob storage

  As a user, all images in the app (generated, uploaded avatars, received in chat)
  should be stored correctly in local IndexedDB,
  and still load and display after switching sessions or restarting the app.

  Background:
    Given the user has opened the app (http://localhost:1212)

  # ============================================
  #  Image storage and loading in chat
  # ============================================

  @BLOB-001
  Scenario: A generated chat image still loads after switching sessions
    Given the user has successfully generated an image in a picture session
    When the user switches to another session
    And switches back to the picture session containing the image
    Then the previously generated images should load and display correctly
    And no broken image icon should appear (BrokenImageOutlinedIcon)
    And no persistent loading spinner should appear (CircularProgress)

  @BLOB-002
  Scenario: Show a loading state while an image loads
    Given the user opens a session containing image messages
    When the image data is loading from IndexedDB
    Then a loading indicator should be displayed (CircularProgress spinner)
    And it should be replaced by the actual image automatically after loading completes

  @BLOB-003
  Scenario: Show a broken image when image data is lost
    Given a session references an image that no longer exists in storage
    When the user views that message
    Then a broken image icon should be displayed (BrokenImageOutlinedIcon)
    And no blank area or error should appear

  # ============================================
  #  Avatar upload and storage
  # ============================================

  @BLOB-004
  Scenario: Upload a user avatar
    Given the user opens the chat settings (Chat tab) of the settings page (/settings)
    When the user clicks the user avatar area to upload an image
    Then the avatar image should appear immediately on the settings page
    And after returning to the chat interface, the avatar next to the user's messages should update to the newly uploaded image

  @BLOB-005
  Scenario: Upload a session assistant avatar
    Given the user opens the settings of a session (Session Settings)
    When the user clicks the assistant avatar area to upload an image
    Then the assistant avatar should update immediately
    And the avatar next to all assistant messages in that session should become the new avatar
    And assistant avatars in other sessions should not be affected

  @BLOB-006
  Scenario: Avatars persist after restarting the app
    Given the user has uploaded a custom user avatar
    When the user closes and reopens the app (refreshes the page http://localhost:1212)
    Then the user avatar should still display as the custom image
    And it should not fall back to the default avatar

  # ============================================
  #  InputBox image attachments
  # ============================================

  @BLOB-007
  Scenario: Add an image attachment by pasting
    Given the user's focus is in the input box
    When the user pastes an image from the clipboard
    Then an image attachment preview should appear below the input box (Attachments component)
    And the image data should be stored correctly

  @BLOB-008
  Scenario: Add an image attachment by dragging
    Given the user is on the chat interface
    When the user drags an image file onto the input box area
    Then a drop hint should be displayed
    And after dropping, an image attachment preview should appear below the input box
    And the image data should be stored correctly

  @BLOB-009
  Scenario: Send a message with an image attachment
    Given the user has added an image attachment in the input box
    And the user has typed the text "Describe this image" in the input box
    When the user clicks send
    Then the user message bubble should display both the text and the image attachment
    And the assistant should be able to recognize the image content and give a relevant reply