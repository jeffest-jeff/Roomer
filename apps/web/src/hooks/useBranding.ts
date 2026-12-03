import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { brandingApi, type Branding } from '@/lib/api'
import { useThemeStore } from '@/stores/theme'

function hexToHsl(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  let h = 0, s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break
      case g: h = (b - r) / d + 2; break
      case b: h = (r - g) / d + 4; break
    }
    h /= 6
  }
  return `${Math.round(h * 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`
}

function applyBrandingCssVars(branding: Branding, isDark: boolean): void {
  const root = document.documentElement
  const color = (isDark ? branding.primaryColorDark : branding.primaryColor) ?? branding.primaryColor
  if (color && /^#[0-9a-fA-F]{6}$/.test(color)) {
    const hsl = hexToHsl(color)
    root.style.setProperty('--primary', hsl)
    root.style.setProperty('--ring', hsl)
  } else if (!color) {
    root.style.removeProperty('--primary')
    root.style.removeProperty('--ring')
  }

  const radiusMap = { sharp: '0.125rem', medium: '0.5rem', large: '0.75rem' }
  if (branding.borderRadius) {
    root.style.setProperty('--radius', radiusMap[branding.borderRadius])
  } else {
    root.style.removeProperty('--radius')
  }
}

export function useBranding(): Branding | undefined {
  const { theme } = useThemeStore()
  const isDark =
    theme === 'dark' ||
    (theme === 'system' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches)

  const { data } = useQuery({
    queryKey: ['branding'],
    queryFn: () => brandingApi.get(),
    select: (r) => r.data,
    staleTime: 5 * 60 * 1000,
  })

  useEffect(() => {
    if (data) applyBrandingCssVars(data, isDark)
  }, [data, isDark])

  // Browser tab title. index.html hard-codes "Roomer", and nothing ever
  // applied the branded app name to it, so renaming the app never changed
  // the tab.
  const appName = data?.appName || 'Roomer'
  useEffect(() => {
    if (!data) return
    document.title = appName
    document.querySelector("meta[name='apple-mobile-web-app-title']")?.setAttribute('content', appName)
  }, [data, appName])

  useEffect(() => {
    if (!data?.faviconPath) return
    const href = `${brandingApi.getFaviconUrl()}?t=${encodeURIComponent(data.faviconPath)}`
    // The server always stores the favicon as PNG, but index.html's
    // <link rel="icon"> declares type="image/svg+xml". Swapping only the href
    // left a PNG behind an SVG type, which browsers reject, so the default icon
    // stayed. Fix the type too, and point the touch icon at it as well.
    const link = document.querySelector("link[rel='icon']") as HTMLLinkElement | null
    if (link) {
      link.type = 'image/png'
      link.href = href
    }
    const touch = document.querySelector("link[rel='apple-touch-icon']") as HTMLLinkElement | null
    if (touch) touch.href = href
  }, [data?.faviconPath])

  return data
}
