# 우리 집 노래방

Windows용 독립 실행 프로그램입니다. 프로그램 UI는 HTML/CSS 웹 글꼴로 표시하며, PC에 설치된 Google Chrome 창을 앱 내부에 연결해 YouTube를 재생합니다. Chrome은 필요하지만 별도 브라우저 창은 화면에 뜨지 않습니다.

## 실행 파일

`site/downloads/woori-home-karaoke.exe`를 실행합니다. YouTube Premium 계정은 앱 안에 연결된 Chrome에서 로그인하면 전용 Chrome 프로필에 저장됩니다.

## 개발 및 다시 빌드

Python 3.12와 Node.js 20 이상이 필요합니다. `desktop`에서 `py -3.12 -m pip install -r electron-app/requirements.txt`로 빌드 의존성을 설치한 뒤 `build.bat`을 실행합니다. 개발 실행은 `electron-app`에서 `npm start`를 사용합니다.

## 사용

- 기본 `링크 기반` 탭에서 상단에 YouTube 링크 또는 검색어를 입력합니다. 재생한 영상은 곡명·가수명·링크와 함께 자동 저장되며 목록에서 검색, 정렬, 수정할 수 있습니다.
- `파일 기반` 탭에서 로컬 미디어를 등록합니다. `곡명 - 가수명.mp4` 형식은 이름을 자동 구분합니다.
- **Windows 작업표시줄의 스피커 메뉴**에서 Scarlett Solo를 선택하고, 앱의 **헤드폰 모니터 출력**을 **Windows 기본 출력**으로 둡니다. Scarlett의 Direct Monitor를 켜고 앱에서 `에코·리버브만 헤드폰으로 듣기`를 선택하면 Scarlett의 원음 위에 앱의 효과만 더해집니다. 앱에서 원음까지 들으려면 Direct Monitor를 끄고 `내 목소리를 헤드폰으로 듣기`를 선택합니다.
- 마이크 음량은 목소리 원음에만 적용됩니다. 에코는 0~200%, 홀 리버브는 0~100%로 따로 조절합니다. 반주만 틀어 놓아도 마이크 입력 신호가 올라오면 Scarlett의 `Analogue 1 + 2` 입력을 확인합니다. Focusrite Control 2의 `Stream` 모드는 컴퓨터 재생 소리를 입력에 섞을 수 있습니다.
- Windows 11에서 `녹음 시작`을 누르면 앱 안 Chrome의 반주와 마이크 효과를 하나의 WebM 오디오 파일로 녹음합니다.
- `녹음` 탭에서 저장 폴더를 바꾸거나 파일을 클릭해 재생합니다. 선택한 파일의 이름을 수정하거나 휴지통으로 보낼 수 있습니다. 기본 폴더는 Windows 문서 폴더의 `우리 집 노래방/녹음`입니다.

이 프로그램은 YouTube 영상을 내려받거나 추출하지 않습니다.
