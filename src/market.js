// 偏好设置不可用时，本页仍可切换主题和视图。
function preference(key, value) {
  try {
    const name = 'openskill.market.' + key
    if (value === undefined) return localStorage.getItem(name)
    localStorage.setItem(name, value)
  } catch {}
}

const theme = document.querySelector('#theme')
const system = matchMedia('(prefers-color-scheme: dark)')
let selected = preference('theme')
function updateTheme() {
  const dark = selected ? selected === 'dark' : system.matches
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  theme.title = dark ? '切换浅色模式' : '切换深色模式'
  theme.setAttribute('aria-label', theme.title)
}
updateTheme()
theme.hidden = false
system.addEventListener('change', updateTheme)
theme.addEventListener('click', () => {
  selected = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  updateTheme()
  preference('theme', selected)
})

const controls = document.querySelector('#controls')
if (controls) {
  const input = controls.querySelector('input')
  const filters = controls.querySelectorAll('[data-kind]')
  const results = document.querySelector('#results')
  const cards = Array.from(results.children, element => ({
    element,
    name: element.querySelector('h3').textContent.toLowerCase(),
    id: element.querySelector('code').textContent.toLowerCase()
  }))
  let kind = 'all'
  function filter() {
    const query = input.value.trim().toLowerCase()
    let count = 0
    for (const {element, name, id} of cards) {
      const match = (kind === 'all' || element.dataset.kind === kind)
        && (name.includes(query) || id.includes(query))
      element.hidden = !match
      if (match) count++
    }
    document.querySelector('#total').textContent = String(count)
    document.querySelector('#empty').hidden = count > 0
    for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.kind === kind))
  }
  for (const button of filters) button.addEventListener('click', () => {
    kind = button.dataset.kind
    filter()
  })
  input.addEventListener('input', filter)
  window.addEventListener('pageshow', filter)
  controls.querySelector('form').addEventListener('submit', event => {
    event.preventDefault()
    filter()
    document.querySelector('#directory').focus()
  })
  document.querySelector('#reset').addEventListener('click', () => {
    kind = 'all'
    input.value = ''
    filter()
    input.focus()
  })
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !event.isComposing && !event.metaKey && !event.ctrlKey && !event.altKey && event.target !== input) {
      event.preventDefault()
      input.focus()
    }
  })

  const views = document.querySelector('.views')
  const buttons = views.querySelectorAll('button')
  function setView(value) {
    results.classList.toggle('list', value === 'list')
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === value))
  }
  for (const button of buttons) button.addEventListener('click', () => {
    setView(button.dataset.view)
    preference('view', button.dataset.view)
  })
  setView(preference('view') === 'list' ? 'list' : 'grid')
  filter()
  controls.hidden = views.hidden = false
}
