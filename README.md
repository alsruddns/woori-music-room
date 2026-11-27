# 우리 집 노래방

Windows용 개인 노래방 앱입니다. HTML/CSS UI 안에 PC의 Google Chrome 창을 연결해 YouTube를 재생하며, 오른쪽에서 마이크 입력, 에코, 리버브, 링크와 로컬 미디어 목록을 관리합니다.

## 다운로드 및 실행

현재 Windows 포터블 빌드와 사용 안내는 `desktop/site`에 있습니다. Chrome이 설치된 Windows PC에서 실행합니다. 소스에서 개발 실행하려면 Python 3.12/PyInstaller와 Node.js 20 이상을 설치한 뒤:

```powershell
cd desktop/electron-app
npm install
npm start
```

Windows 배포 파일은 `desktop/electron-app`에서 `npm run build`로 생성합니다. 자세한 사용법은 [desktop/README.md](desktop/README.md)를 참고하세요.

## 현재 범위

- 앱 안의 YouTube 브라우저와 이동/새로고침
- 입력 장치와 출력 장치 선택
- 마이크 음량, 에코, 리버브와 헤드폰 모니터링
- 로컬 미디어 목록, 곡명/가수명 수정
- YouTube 로그인을 위한 지속 프로필

앱은 YouTube 영상을 내려받거나 추출하지 않습니다. 곡 목록에는 본인이 소유했거나 이용 허가를 받은 파일만 등록하세요. YouTube 계정은 앱 내부 브라우저에 로그인하면 그 앱 프로필에 저장됩니다.

`public/`과 `server.py`는 초기 웹 실험용 코드이며 현재 데스크톱 앱 실행 경로와 별개입니다.
