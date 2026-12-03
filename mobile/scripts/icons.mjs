import { mkdirSync } from 'node:fs'
import sharp from 'sharp'
mkdirSync('public', { recursive: true })
for (const size of [192, 512]) await sharp('../assets/m4code.png').resize(size, size).png().toFile(`public/icon-${size}.png`)
