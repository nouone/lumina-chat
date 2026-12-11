@P0 @image
Feature: Image generation session

  As a user, when I enter a prompt in a picture session,
  I should see the full flow of the image from loading state to final display,
  and the generated image should be saved and browsed correctly.

  Background:
    Given the user has opened the app (http://localhost:1212)
    And the user has configured a model that supports image generation (e.g. DALL-E / Gemini)

  # ============================================
  #  Image generation in a picture session
  # ============================================

  @IMG-GEN-001
  Scenario: Generate an image in a picture session
    Given the user created a new "picture" type session in the session list
    When the user types "A Shiba Inu wearing sunglasses surfing" in the input box
    And the user clicks the send button
    Then the user message bubble should display the prompt text
    And a loading indicator should appear in the assistant message area
    And after image generation completes, the loading indicator disappears
    And the generated image should be displayed in the assistant message (PictureGallery component)
    And the image should render correctly, not a broken image

  @IMG-GEN-002
  Scenario: Generate multiple images
    Given the user set the image generation count to 2 or more in the session settings
    When the user sends an image generation request
    Then the assistant message should display the corresponding number of images
    And each image should load and display correctly

  @IMG-GEN-003
  Scenario: Click an image to view it enlarged
    Given the assistant message already contains a generated image
    When the user clicks one of the images
    Then an image viewer should pop up (PhotoSwipe gallery)
    And the image should be displayed in full-screen or enlarged mode
    And the user can close the viewer and return to the session

  @IMG-GEN-004
  Scenario: Show an error message when image generation fails
    Given the user's model quota is exhausted or the API Key is invalid
    When the user sends an image generation request
    Then an error hint should be displayed in the assistant message (MessageErrTips component)
    And no broken image or blank area should be shown

  @IMG-GEN-005
  Scenario: Continue generating more images in a picture session
    Given the assistant has completed one image generation
    When the user continues with a new prompt and sends it
    Then a new set of messages (user + assistant) should be added
    And the new assistant message should generate a new image
    And the previously generated images should remain displayed

  # ============================================
  #  Image Creator (standalone image creator)
  # ============================================

  @IMG-CREATOR-001
  Scenario: Generate an image with Image Creator
    Given the user navigates to the Image Creator page (/image-creator)
    When the user types a description in the prompt input area
    And the user clicks the send/generate button
    Then a loading state should be displayed (LoadingShimmer)
    And after generation completes, the images should be displayed in the GeneratedImagesGallery area
    And the images should load correctly, not broken images

  @IMG-CREATOR-002
  Scenario: Image Creator generation history
    Given the user has generated images in Image Creator
    When the user views the history panel (HistoryPanel)
    Then the previous generation records should be visible (HistoryItem)
    And each record should display a thumbnail
    And clicking a record should show the corresponding generation result

  @IMG-CREATOR-003
  Scenario: Image Creator switching model and aspect ratio
    Given the user is on the Image Creator page
    When the user clicks the model selector to switch to another image model
    And the user selects a different image ratio (e.g. 16:9)
    Then the settings should be saved
    And the next generation should use the new model and ratio