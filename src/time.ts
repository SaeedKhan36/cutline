export function clock(seconds: number, precise = false) {
  const milliseconds = Math.max(0, Math.round((seconds || 0) * 1000))
  const whole = Math.floor(milliseconds / 1000)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor(whole / 60) % 60
  const cols = [minutes, whole % 60].map(value => String(value).padStart(2, '0'))
  if (hours) cols.unshift(String(hours).padStart(2, '0'))
  return cols.join(':') + (precise ? '.' + String(milliseconds % 1000).padStart(3, '0') : '')
}

export function fileSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(bytes || 1) / Math.log(1024))))
  return `${(bytes / 1024 ** index).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[index]}`
}

export function describeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').split('\n').slice(0, 2).join(' ')
}
