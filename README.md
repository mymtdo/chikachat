# 치카톡

지하아이돌 오타쿠끼리 1:1 랜덤 채팅. 고른 장르(왕도·전파·악곡파·각코이·라우드·야미·본토)가 비슷한 사람부터 연결합니다.

Cloudflare Workers 하나로 페이지(`public/`)와 채팅 서버(`src/worker.js`, Durable Object)를 함께 배포합니다.

## 로컬 실행

```bash
npm install
npm run dev        # http://localhost:8787
```

## 배포

**대시보드에서 (GitHub 연결)**
Cloudflare 대시보드 → Workers & Pages → Create → Import a repository → 이 저장소 선택.
설정은 `wrangler.jsonc`를 그대로 읽으므로 따로 바꿀 것 없음. 이후 push할 때마다 자동 배포.

**터미널에서**
```bash
npx wrangler login
npm run deploy
```

## 동작 규칙

- 매칭: 장르 조합이 완전히 같은 사람 → 3초 뒤 절반 이상 겹침 → 6초 뒤 하나라도 겹침 → 10초 뒤 아무나
- 차단: 차단한 상대와는 다시 연결되지 않음 (서버에 영구 저장)
- 신고: 서로 다른 5명(IP 기준)에게 신고당하면 입장 금지. 기기 차단은 영구, IP 차단은 7일
- 도배: 3초에 6개 넘게 보내면 전송 안 됨
- 대화 내용은 어디에도 저장하지 않음
- 신고는 사유만 Workers 로그(대시보드 → Observability)에 남음. 누가 신고했는지·누가 신고당했는지는 로그에 없음

## 서버에 저장되는 것 (Durable Object DB)

- 차단: 기기 ID 쌍
- 신고 횟수 집계용: 기기 ID, IP 변환값(신고자·피신고자), 시각
- 입장 금지 명단: 기기 ID, IP 변환값
- IP는 원래 주소로 되돌릴 수 없게 변환해서 저장. 변환에 쓰는 비밀값은 처음 실행할 때 무작위로 만들어 서버 저장소에만 보관 (코드에 없음)
