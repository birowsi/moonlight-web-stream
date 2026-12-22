export function preferOpusStereo(sdp: string): string {
    const newline = sdp.includes("\r\n") ? "\r\n" : "\n"
    const sections = sdp.split(/(?=^m=)/m)
    return sections.map(section => {
        const lines = section.split(newline)
        if (!lines[0].startsWith("m=audio ") || lines[0].split(/\s+/)[1] === "0" ||
            lines.indexOf("a=inactive") !== -1 || lines.indexOf("a=sendonly") !== -1) return section

        for (let index = 0; index < lines.length; index++) {
            const match = /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(lines[index])
            if (!match) continue
            const prefix = `a=fmtp:${match[1]}`
            const formatIndex = lines.findIndex(line => line.startsWith(prefix + " "))
            if (formatIndex === -1) {
                lines.splice(index + 1, 0, `${prefix} stereo=1`)
                index++
            } else {
                const parameters = lines[formatIndex].slice(prefix.length + 1).split(";")
                    .map(parameter => parameter.trim())
                    .filter(parameter => parameter && !/^stereo\s*=/i.test(parameter))
                lines[formatIndex] = `${prefix} ${[...parameters, "stereo=1"].join(";")}`
            }
        }
        return lines.join(newline)
    }).join("")
}
