# Night Bites – TikTok bridge

ตัวกลางระหว่าง TikTok LIVE กับเกม Roblox (Roblox ต่อ TikTok ตรงๆ ไม่ได้)

## รันบนเครื่องตัวเอง
1. ติดตั้ง Node.js 18+ แล้วในโฟลเดอร์นี้รัน `npm install`
2. ตั้งรหัสลับ แล้วรัน
   - Windows (PowerShell): `$env:BRIDGE_API_KEY="รหัสของคุณ"; npm start`
   - Mac/Linux: `BRIDGE_API_KEY=รหัสของคุณ npm start`
3. Roblox ต้องเรียกผ่าน HTTPS ที่เข้าถึงได้จากอินเทอร์เน็ต ถ้ารันในเครื่อง ให้ใช้ Cloudflare Tunnel:
   `cloudflared tunnel --url http://localhost:3000` จะได้ลิงก์ `https://....trycloudflare.com`

## หรือโฮสต์ (Render / Railway / Fly.io)
อัปโหลดโฟลเดอร์นี้ ตั้ง env `BRIDGE_API_KEY` คำสั่งเริ่ม `npm start` จะได้ลิงก์ HTTPS

## ตั้งค่าในเกม
- `ServerScriptService.TikTokConfig`: `BridgeUrl = "https://ลิงก์ของคุณ"` (ไม่มี / ท้าย) และ `ApiKey = "รหัสเดียวกัน"`
- Game Settings > Security > เปิด **Allow HTTP Requests**
- เผยแพร่เกม แล้วเล่นจากเกมที่เผยแพร่ ใส่ @ชื่อ TikTok ตอนกำลังไลฟ์อยู่
- ถ้าอยากให้รูปโปรไฟล์ขึ้น ต้องเปิด Editable Images ใน Experience Settings > Security

## หมายเหตุ
- ถ้ายังไม่ได้ไลฟ์ เซิร์ฟเวอร์จะลองต่อใหม่เองทุก 15 วินาที
- ปิดเกมแล้วไม่มีใครดึงข้อมูล 2 นาที เซิร์ฟเวอร์จะตัดการเชื่อมต่อเอง
