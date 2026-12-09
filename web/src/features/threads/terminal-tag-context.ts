import { createContext, useContext } from 'react'

/**
 * Whether terminal tool rows should say which terminal they ran in. False
 * while the thread has only ever shown one terminal, so single-terminal
 * transcripts read exactly as before.
 */
export const TerminalTagContext = createContext(false)

export const useShowTerminalTags = (): boolean => useContext(TerminalTagContext)
