// The second test guest, in a frame of the trial's page: it is there to hear the first one, and to be heard by it.
import { Guest, type GuestEvents } from './guest.ts'

declare global {
  interface Window {
    second?: (on: GuestEvents) => Guest
  }
}
window.second = on => new Guest(on)
