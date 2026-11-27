# 우리 집 노래방

Windows용 독립 실행 프로그램입니다. 프로그램 UI는 HTML/CSS 웹 글꼴로 표시하며, PC에 설치된 Google Chrome 창을 앱 내부에 연결해 YouTube를 재생합니다. Chrome은 필요하지만 별도 브라우저 창은 화면에 뜨지 않습니다.

## 실행 파일

`site/downloads/woori-home-karaoke.exe`를 실행합니다. YouTube Premium 계정은 앱 안에 연결된 Chrome에서 로그인하면 전용 Chrome 프로필에 저장됩니다.

## 개발 및 다시 빌드

Python 3.12와 Node.js 20 이상이 필요합니다. `desktop`에서 `py -3.12 -m pip install -r electron-app/requirements.txt`로 빌드 의존성을 설치한 뒤 `build.bat`을 실행합니다. 개발 실행은 `electron-app`에서 `npm start`를 사용합니다.

## 사용

- 기본 `링크 기반` 탭에서 상단에 YouTube 링크 또는 검색어를 입력합니다. 재생한 영상은 곡명·가수명·링크와 함께 자동 저장되며 목록에서 검색, 정렬, 수정할 수 있습니다.
- `파일 기반` 탭에서 로컬 미디어를 등록합니다. `곡명 - 가수명.mp4` 형식은 이름을 자동 구분합니다.
- 오른쪽 패널에서 Scarlett Solo 마이크와 헤드폰 출력을 선택하고, 에코와 리버브를 조절합니다.
- 에코/리버브 모니터링 때는 Scarlett의 Direct 버튼을 끕니다.

이 프로그램은 YouTube 영상을 내려받거나 추출하지 않습니다.
