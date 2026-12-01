const criteria = [
  {
    code: "1.1", weight: 2,
    title: "Настройка маршрутизации и сетевая трансляция адресов на устройстве ISP",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Маршрутизация и сетевая трансляция адресов выполнена в одном из офисов.",
      "Маршрутизация и сетевая трансляция адресов выполнена в соответствии с заданием."
    ]
  },
  {
    code: "1.2", weight: 2,
    title: "Установлены IP-адреса и имена устройств на всех устройствах",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "На 2 устройствах установлены корректный IP-адрес и имя.",
      "На всех устройствах установлены корректный IP-адрес, время и имя."
    ]
  },
  {
    code: "1.3", weight: 2,
    title: "Разделение на подсети выполнено в соответствии с заданием",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Две маски подсети рассчитаны верно.",
      "Все подсети рассчитаны верно."
    ]
  },
  {
    code: "1.4", weight: 2,
    title: "Настроены подинтерфейсы на HQ-RTR в соответствии с заданием",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Не все интерфейсы настроены согласно заданию.",
      "Все интерфейсы настроены согласно заданию."
    ]
  },
  {
    code: "1.5", weight: 2,
    title: "Настройка автоматического распределения IP-адресов на маршрутизаторе HQ-RTR",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Настройка произведена, один из параметров настроен некорректно или не настроен.",
      "Настройка произведена в соответствии с заданием: адрес шлюза выбран верно, доменное имя верно, сервер доменных имён настроен верно."
    ]
  },
  {
    code: "1.6", weight: 2,
    title: "Настроен туннель между офисами HQ и BR",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Туннель сконфигурирован с ошибками либо сконфигурирован только с одной стороны.",
      "Туннель сконфигурирован и работает."
    ]
  },
  {
    code: "1.7", weight: 2,
    title: "Настроена сетевая трансляция адресов в сетях офисов, все устройства имеют выход в Интернет",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Устройства одной из зон не имеют выхода в сеть Интернет и Всемирную паутину.",
      "Устройства всех зон имеют выход в сеть Интернет и Всемирную паутину."
    ]
  },
  {
    code: "1.8", weight: 3,
    title: "Настроена динамическая маршрутизация в соответствии с заданием",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Протокол динамической маршрутизации настроен, не все сети доступны, устройства одной из зон недоступны.",
      "Протокол динамической маршрутизации настроен, все сети доступны, пассивные интерфейсы настроены по умолчанию, активным выбран туннельный интерфейс, ключевая информация настроена, защита выполнена в соответствии с заданием."
    ]
  },
  {
    code: "1.9", weight: 1,
    title: "Настроен протокол удалённого доступа на устройствах HQ-SRV и BR-SRV",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Удалённый доступ настроен, две настройки не соответствуют заданию.",
      "Удалённый доступ настроен в соответствии с заданием: порт выбран верно, баннер установлен верно, разрешён вход только определённых пользователей, настройка максимального количества подключений выполнена."
    ]
  },
  {
    code: "1.10", weight: 2,
    title: "Настройка локальных учётных записей в соответствии с заданием",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Одна учётная запись не настроена либо учётные записи созданы не на всех нужных устройствах.",
      "Настройка произведена корректно."
    ]
  },
  {
    code: "1.11", weight: 3,
    title: "Конфигурация сервера доменных имён содержит зоны прямого и обратного просмотра и пересылку на публичный сервер",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Сервер доменных имён запущен, отсутствует одна зона обратного просмотра или допущена одна ошибка в записях зон прямого либо обратного просмотра, либо не настроена пересылка.",
      "Сервер службы доменных имён запущен, состав и наполнение зон прямого и обратного просмотра соответствуют заданию, работает пересылка на общедоступный сервер."
    ]
  },
  {
    code: "1.12", weight: 1,
    title: "Время установлено согласно месту проведения экзамена",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Корректная временная зона установлена только на серверах и клиенте, но отсутствует на маршрутизаторах.",
      "Корректная временная зона установлена на всех устройствах согласно заданию."
    ]
  },
  {
    code: "1.13", weight: 1,
    title: "Отчёт составлен в соответствии с ГОСТ Р 7.0.97-2016",
    levels: [
      "Действие не было выполнено, результат отсутствует.",
      "Отчёт составлен, но оформление не соответствует требованиям инструкции по оформлению отчёта.",
      "Отчёт составлен в соответствии с ГОСТ Р 7.0.97-2016."
    ]
  }
];

const list = document.querySelector("#criteria-list");
const empty = document.querySelector("#criteria-empty");
const count = document.querySelector("#criteria-count");
const officialState = document.querySelector("#official-state");
let officialResults = new Map();

function formatScore(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(".", ",");
}

function scoreLabel(value) {
  if (value === 1) return "1 балл";
  if (Number.isInteger(value) && value >= 2 && value <= 4) return `${value} балла`;
  if (!Number.isInteger(value)) return `${formatScore(value)} балла`;
  return `${value} баллов`;
}

function card(item) {
  const official = officialResults.get(item.code);
  const article = document.createElement("article");
  article.className = "criterion-card";
  article.innerHTML = `
    <header class="criterion-head">
      <span class="criterion-code">${item.code}</span>
      <h2>${item.title}</h2>
      <span class="criterion-weight"><strong>${item.weight}</strong><span>макс.</span></span>
    </header>
    <ol class="rubric">
      ${item.levels.map((text, level) => `<li><span class="level level-${level}">${level}</span><span>${text}</span></li>`).join("")}
    </ol>
    ${official ? `<div class="official-evidence">
      <div><strong>Основание оценки</strong><p></p></div>
      <span class="official-total ${official.status}">${official.level == null ? "Итого — не оценено" : `Итого — ${scoreLabel(official.score)}`}</span>
    </div>` : ""}`;
  if (official) article.querySelector(".official-evidence p").textContent = official.evidence;
  return article;
}

function render(query = "") {
  const needle = query.trim().toLocaleLowerCase("ru");
  const visible = criteria.filter((item) => !needle || `${item.code} ${item.title} ${item.levels.join(" ")}`.toLocaleLowerCase("ru").includes(needle));
  list.replaceChildren(...visible.map(card));
  count.textContent = `${visible.length} из ${criteria.length} критериев`;
  empty.hidden = visible.length > 0;
}

document.querySelector("#criteria-search").addEventListener("input", (event) => render(event.target.value));
render();

fetch("/api/official")
  .then(async (response) => {
    if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
    return response.json();
  })
  .then((official) => {
    officialResults = new Map(official.criteria.map((criterion) => [criterion.code, criterion]));
    officialState.textContent = `Последняя официальная оценка: ${formatScore(official.score)} / ${official.maxScore} · оценено ${official.evaluatedCount} из ${official.criteria.length} критериев.`;
    render(document.querySelector("#criteria-search").value);
  })
  .catch((error) => {
    officialState.textContent = `${error.message}. Запустите проверку на главной странице.`;
  });
