import { globalDefaultSettings, getLocalStreamSettings } from "../component/settings_menu.js"

// old doesn't exist anymore and is always replaced with moonlight when loading the settings
export type PageStyle = "standard" | "old" | "moonlight"

let currentStyle: PageStyle | null = null
const styleLink = document.getElementById("style") as HTMLLinkElement

function toAbsolute(path: string) {
    return new URL(path, document.baseURI).href
}

export function setStyle(style: PageStyle) {
    if (!currentStyle) {
        document.head.appendChild(styleLink)
    }

    const path = `styles/${style}.css`
    const absolute = toAbsolute(path)

    if (styleLink.href !== absolute) {
        styleLink.href = absolute
    }

    currentStyle = style
}

export function getStyle(): PageStyle {
    return currentStyle as PageStyle
}

export function applyUiScale(uiScale: number) {
    const parsed = Number(uiScale)
    const clamped = Number.isFinite(parsed) ? Math.min(150, Math.max(100, parsed)) : 100
    document.documentElement.style.setProperty("--ml-ui-scale", `${clamped / 100}`)
    document.documentElement.style.fontSize = `${16 * (clamped / 100)}px`
}

const settings = getLocalStreamSettings(globalDefaultSettings())

setStyle(settings.pageStyle)
applyUiScale(settings.uiScale)
