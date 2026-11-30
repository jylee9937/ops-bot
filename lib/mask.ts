declare const masked: unique symbol;

/**
 * 입구에서 허용 목록을 통과한 글자. 이 파일 밖에서는 만들 수 없으므로
 * 저장·Claude·Slack이 원문 문자열을 받는 코드는 컴파일되지 않는다.
 * 개인정보를 걷어 낸 글자일 뿐 믿을 수 있는 글자는 아니다. Sentry 이벤트는 위조될 수 있으니
 * Slack·Claude로 보낼 때 따로 막는다.
 */
export type MaskedText = string & { readonly [masked]: true };

export type MaskedFrame = {
  filename: MaskedText;
  function: MaskedText | null;
  line: number | null;
};

const MAX_LENGTH = 200;
// 정규식을 돌리기 전에 입력 크기를 제한한다.
const MAX_INPUT = 2_000;

// 태그는 코드에 적는 값이라 영문 식별자만 인정한다. 사람 이름이 태그로 통과하지 않게 한다.
const TAG = /^\[[A-Za-z0-9_\-/.]{1,40}\]/;
const EXCEPTION_TYPE = /^[A-Za-z_$][\w$.]{0,79}$/;
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;
const URL_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const MOBILE = /(?<!\d)(?:\+?82[-.\s]?)?0?1[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/g;
const LANDLINE = /(?<!\d)0\d{1,2}[-.\s]\d{3,4}[-.\s]\d{4}(?!\d)/g;
const LONG_NUMBER = /(?<!\d)\d(?:[-.\s]?\d){9,}(?!\d)/g;

// 보이지 않는 문자는 자르기 전에 지운다. 남겨 두면 그 앞에서 잘린 이메일 조각이 정규식을 빠져나간다.
function firstLine(raw: string): string {
  return raw.slice(0, MAX_INPUT).replace(/\p{Cf}/gu, "").trimStart().split(LINE_BREAK, 1)[0];
}

function beforeColon(text: string): string {
  return text.split(/[:：]/, 1)[0];
}

function withoutUrlParts(text: string): string {
  return text.replace(URL_ORIGIN, "").split(/[?#]/, 1)[0];
}

// 개인정보를 숨기고 공백을 정리한다. %40은 인코딩된 @라 먼저 되돌린다.
function scrub(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/%40/gi, "@")
    .replace(EMAIL, "[이메일]")
    .replace(MOBILE, "[전화번호]")
    .replace(LANDLINE, "[전화번호]")
    .replace(LONG_NUMBER, "[숫자]")
    .replace(/\s+/g, " ")
    .trim();
}

// 정규식을 먼저 돌리고 나서 자른다. 반대로 하면 잘린 이메일이 정규식을 빠져나간다.
function finish(text: string, fallback: string): MaskedText {
  return Array.from(scrub(text) || fallback)
    .slice(0, MAX_LENGTH)
    .join("")
    .trimEnd() as MaskedText;
}

/** 로그 메시지에서 `[태그]`와 콜론 앞 고정 문구만 남긴다. 콜론 뒤의 변수는 버린다. */
export function maskLogMessage(raw: string): MaskedText {
  return finish(beforeColon(firstLine(raw)), "(메시지 없음)");
}

// 커밋 제목 안의 주소. 쿼리에 토큰이 붙을 수 있어 통째로 숨긴다.
const URL_ANYWHERE = /[a-z][a-z0-9+.-]*:\/\/\S*/gi;

/**
 * 커밋 메시지의 첫 줄(배포 성공 알림용, D23). `feat: …`처럼 콜론 뒤가 내용이라 로그 메시지와 달리 남긴다.
 * 주소·개인정보·토큰처럼 보이는 값은 숨긴다. 본문과 작성자는 읽지 않는다. 남는 글이 없으면 null이다.
 */
export function maskCommitTitle(raw: string): MaskedText | null {
  // 토큰을 먼저 숨긴다. 숫자 정규식이 먼저 돌면 토큰이 조각나 그대로 남는다.
  const text = scrub(withoutTokens(firstLine(raw).replace(URL_ANYWHERE, "[주소]")));
  return text ? finish(text, "") : null;
}

/**
 * 예외는 타입을 남기고, 메시지는 `[태그]`로 시작할 때만 고정 문구를 함께 남긴다.
 * 태그 없는 예외 메시지는 코드 문구인지 변수가 섞였는지 구분할 수 없어 버린다.
 */
export function maskException(type: string, value?: string | null): MaskedText {
  const name = EXCEPTION_TYPE.test(type) ? type : "알 수 없는 예외";
  const message = value ? beforeColon(firstLine(value)).trim() : "";
  return finish(TAG.test(message) ? `${message} (${name})` : name, name);
}

// 함수 이름은 코드 식별자 꼴의 앞부분만 받는다. 공백·괄호·콜론 뒤(설명·값)는 버린다.
const FUNCTION_NAME = /^(?:async |new )?([A-Za-z_$<][\w$.<>[\]]{0,79})/;
// 파일 경로에 쓰는 글자로 된 앞부분만 받는다. 공백 뒤 설명 같은 꼬리를 버린다.
const FILE_PATH = /^[\w$./@~+\-[\]()]{1,200}/;
// 숫자와 영문이 섞인 32자 이상 덩어리(토큰·서명·키로 보이는 값)는 숨긴다.
const TOKEN_LIKE = /[A-Za-z0-9_\-+=]{32,}/g;

function withoutTokens(text: string): string {
  return text.replace(TOKEN_LIKE, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? "[숨김]" : run));
}

const HTTP_METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (?=\/)/;
// 경로·파일·함수 이름에 쓰는 글자(`:id`·`{id}`·`[id]`·`<anonymous>` 포함). 공백·괄호는 없다.
const ROUTE_CHAR = String.raw`[\p{L}\p{N}_$./@~+\-[\]%:{}<>]`;
// 괄호 묶음은 뒤에 글자가 이어지는 것(`app/(main)/page.tsx`)과 맨 끝 하나(`함수(파일)`)만 받는다.
// `함수(파일)(꼬리)`처럼 이어 붙인 두 번째 묶음은 버린다.
const ROUTE_PATH = new RegExp(
  String.raw`^${ROUTE_CHAR}*(?:\(${ROUTE_CHAR}*\)${ROUTE_CHAR}+)*(?:\(${ROUTE_CHAR}*\))?`,
  "u",
);

/**
 * Sentry culprit에서 사이트 주소와 쿼리·해시를 떼고, culprit이 실제로 쓰는 꼴만 남긴다:
 * `METHOD /경로`, `/경로`, `함수(파일)`, `파일 in 함수`. 그 뒤의 꼬리는 버린다.
 * culprit은 Slack과 Claude로 가는데 위조된 이벤트는 여기에 아무 글이나 넣을 수 있다.
 * 개인정보는 자르기 전에 숨긴다(`[이메일]` 같은 표시는 허용 글자라 남는다).
 */
export function maskRoute(raw: string): MaskedText {
  const text = scrub(withoutUrlParts(firstLine(raw)));
  const method = HTTP_METHOD.exec(text)?.[0] ?? "";
  const rest = text.slice(method.length);
  const path = ROUTE_PATH.exec(rest)?.[0] ?? "";
  const after = rest.slice(path.length);
  const fn = path && after.startsWith(" in ") ? FUNCTION_NAME.exec(after.slice(4))?.[1] : undefined;
  return finish(withoutTokens(`${method}${path}${fn ? ` in ${fn}` : ""}`), "/");
}

/**
 * 스택 프레임에서 파일·함수·줄만 남긴다. 소스 코드와 변수 값은 받지 않는다.
 * 프레임은 Claude·DB·Slack으로 가므로 경로·식별자 꼴만 허용하고 토큰처럼 보이는 값은 숨긴다.
 */
export function maskFrame(frame: {
  filename?: string | null;
  function?: string | null;
  line?: number | null;
}): MaskedFrame {
  const { line } = frame;
  const path = FILE_PATH.exec(withoutUrlParts(firstLine(frame.filename ?? "")).trim())?.[0] ?? "";
  const fn = frame.function ? (FUNCTION_NAME.exec(firstLine(frame.function).trim())?.[1] ?? "") : "";
  return {
    filename: finish(withoutTokens(path), "(파일 없음)"),
    function: fn ? finish(withoutTokens(fn), "(함수 없음)") : null,
    line: line != null && Number.isInteger(line) && line > 0 ? line : null,
  };
}

/** DB에서 읽은 글자. 저장 칸은 MaskedText만 받으므로 다시 검사하지 않는다. 표를 읽을 때만 쓴다. */
export function maskedFromStore(text: string): MaskedText {
  return text as MaskedText;
}

/** 마스킹된 글자에서 `[태그]`의 이름을 꺼낸다. 영역 판단에 쓴다. */
export function tagOf(text: MaskedText): MaskedText | null {
  const match = TAG.exec(text);
  return match ? (match[0].slice(1, -1) as MaskedText) : null;
}
