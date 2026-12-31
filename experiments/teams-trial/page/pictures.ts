// The two pictures the guest sends: its camera tile and one slide, drawn on canvases and kept moving by a timer that
// doesn't stop when the window is covered.
const INK = '#f6f7f9'
const DIM = '#cfd3da'
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'

function canvas(draw: (g: CanvasRenderingContext2D, t: number) => void, fps: number) {
  const at = document.createElement('canvas')
  at.width = 1280
  at.height = 720
  const g = at.getContext('2d', { alpha: false })!
  const paint = () => draw(g, Date.now())
  paint()
  const clock = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${1000 / fps})`])))
  clock.onmessage = paint
  return { at, stream: at.captureStream(fps), stop: () => clock.terminate() }
}

const text = (g: CanvasRenderingContext2D, what: string, x: number, y: number, size: number, colour: string, weight = 400) => {
  g.fillStyle = colour
  g.font = `${weight} ${size}px ${FONT}`
  g.fillText(what, x, y, 1280 - x - 48)
}
const clockText = (t: number) => new Date(t).toLocaleTimeString('en-GB') + '.' + Math.floor((t % 1000) / 100)

export function tile(name: string, doing: () => string) {
  return canvas((g, t) => {
    g.fillStyle = '#0b0d12'
    g.fillRect(0, 0, 1280, 720)
    text(g, name.split(/ - | \(/)[0], 64, 220, 120, INK, 700)
    text(g, 'AI assistant. This is a test.', 64, 300, 48, DIM)
    text(g, 'Nothing is recorded or written down.', 64, 364, 40, DIM)
    text(g, doing(), 64, 500, 48, '#5eb8ff', 600)
    text(g, clockText(t), 64, 650, 72, INK, 700)
    g.fillStyle = '#5eb8ff'
    g.fillRect(((t / 4) % 1360) - 80, 700, 80, 12)
  }, 15)
}

export function slides() {
  let page = 1
  const it = canvas((g, t) => {
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, 1280, 720)
    text(g, `Test slide ${page}`, 64, 130, 80, '#14161b', 700)
    let y = 210
    for (const size of [44, 32, 24, 18, 14]) {
      text(g, `Can you read this line? It is ${size} points high.`, 64, y, size, '#14161b')
      y += size + 34
    }
    for (let x = 0; x < 320; x += 4) {
      g.fillStyle = '#14161b'
      g.fillRect(64 + x, 500, 2, 80)
    }
    text(g, clockText(t), 64, 660, 40, '#545b69')
  }, 5)
  return { ...it, next: () => void page++ }
}
