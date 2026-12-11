import { useAtom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import { useState } from 'react'

const MAX_HISTORY_LENGTH = 20
const inputBoxHistoryAtom = atomWithStorage<string[]>('input-box-history', [])

const useInputBoxHistory = () => {
  const [currentHistoryIndex, setCurrentHistoryIndex] = useState(-1)
  const [inputBoxHistory, setInputBoxHistory] = useAtom(inputBoxHistoryAtom)

  const addInputBoxHistory = (input: string) => {
    setInputBoxHistory([input, ...inputBoxHistory.filter((h) => h !== input)].slice(0, MAX_HISTORY_LENGTH))
  }

  const clearInputBoxHistory = () => {
    setInputBoxHistory([])
  }

  const getPreviousHistoryInput = () => {
    if (currentHistoryIndex < inputBoxHistory.length - 1) {
      // If the current index is less than history length minus 1, there's history to move forward to
      const previousIndex = currentHistoryIndex + 1
      setCurrentHistoryIndex(previousIndex)
      return inputBoxHistory[previousIndex]
    }
  }

  const getNextHistoryInput = () => {
    if (currentHistoryIndex > 0) {
      // If the current index is greater than 0, there's history to move back to
      const nextIndex = currentHistoryIndex - 1
      setCurrentHistoryIndex(nextIndex)
      return inputBoxHistory[nextIndex]
    }
  }

  const resetHistoryIndex = () => {
    setCurrentHistoryIndex(-1)
  }

  return {
    inputBoxHistory,
    addInputBoxHistory,
    clearInputBoxHistory,
    getPreviousHistoryInput,
    getNextHistoryInput,
    resetHistoryIndex,
  }
}

export default useInputBoxHistory
