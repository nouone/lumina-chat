import 'i18next'

/**
 * The bundled locale resources contain no null translations, so `t()` always
 * resolves to a string. Declaring that here keeps `t()` assignable to the
 * `string | undefined` props it feeds (aria-label and friends) without a
 * runtime option change.
 */
declare module 'i18next' {
  interface CustomTypeOptions {
    returnNull: false
  }
}
