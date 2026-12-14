// Owned vector drawing; no external image, font download or runtime dependency.
import AppKit
let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
func render(_ size: Int, _ file: String) throws {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let ctx = NSGraphicsContext.current!.cgContext
    let scale = CGFloat(size) / 1024
    ctx.scaleBy(x: scale, y: scale)
    let rect = CGRect(x: 64, y: 64, width: 896, height: 896)
    let path = NSBezierPath(roundedRect: rect, xRadius: 202, yRadius: 202)
    path.addClip()
    let gradient = NSGradient(starting: NSColor(srgbRed: 0.07, green: 0.35, blue: 0.80, alpha: 1), ending: NSColor(srgbRed: 0.22, green: 0.63, blue: 1.0, alpha: 1))!
    gradient.draw(in: rect, angle: 90)
    NSColor.white.withAlphaComponent(0.18).setStroke()
    path.lineWidth = 3
    path.stroke()
    let glyph = NSBezierPath()
    glyph.lineWidth = 54
    glyph.lineCapStyle = .round
    glyph.lineJoinStyle = .round
    glyph.move(to: NSPoint(x: 296, y: 646))
    glyph.line(to: NSPoint(x: 445, y: 512))
    glyph.line(to: NSPoint(x: 296, y: 378))
    glyph.move(to: NSPoint(x: 516, y: 375))
    glyph.line(to: NSPoint(x: 719, y: 375))
    NSColor.white.setStroke()
    glyph.stroke()
    NSGraphicsContext.restoreGraphicsState()
    try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(file))
}
for size in [16, 32, 48, 64, 128, 256, 512, 1024] {
    try render(size, "icon-\(size).png")
}
