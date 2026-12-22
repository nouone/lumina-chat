import { describe, expect, it, vi } from 'vitest'
import type { PageDebugger } from './page-debugger'
import { dispatchPageInput, keyDefinition, parsePageInputRequest } from './page-input'

describe('page input', () => {
  it('accepts only well-formed requests', () => {
    expect(parsePageInputRequest('{"operation":"k","id":1,"kind":"click","x":10,"y":20}')).toEqual({
      operation: 'k',
      id: 1,
      kind: 'click',
      x: 10,
      y: 20,
    })
    expect(parsePageInputRequest('{"operation":"k","id":1,"kind":"click","x":"10","y":20}')).toBeUndefined()
    expect(parsePageInputRequest('{"operation":"k","id":1.5,"kind":"key","key":"a"}')).toBeUndefined()
    expect(parsePageInputRequest('not json')).toBeUndefined()
  })

  it('describes named and printable keys', () => {
    expect(keyDefinition('Enter')).toMatchObject({ code: 'Enter', keyCode: 13, text: '\r' })
    expect(keyDefinition('a')).toMatchObject({ code: 'KeyA', keyCode: 65, text: 'a' })
    expect(keyDefinition('7')).toMatchObject({ code: 'Digit7', keyCode: 55 })
    expect(keyDefinition('F13')).toBeUndefined()
  })

  it('sends a click as move, press and release at the point', async () => {
    const send = vi.fn(async () => ({}))
    await dispatchPageInput({ send } as unknown as PageDebugger, { operation: 'k', id: 1, kind: 'click', x: 5, y: 6 })
    expect(send.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { type: 'mouseMoved', x: 5, y: 6 },
      { type: 'mousePressed', x: 5, y: 6, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', x: 5, y: 6, button: 'left', buttons: 0, clickCount: 1 },
    ])
  })
})
