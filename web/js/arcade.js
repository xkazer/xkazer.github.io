(function () {
  'use strict';

  // EmulatorJS 4.2.3 本地资源目录（前端、街机内核、压缩库、中文语言包），不依赖外部 CDN
  var EJS_DATA_PATH = 'emulatorjs/';
  // fbneo 是 EmulatorJS 的默认街机内核，覆盖 CPS1 / CPS2 / NeoGeo 等
  var EJS_CORE = 'fbneo';
  // CPS1 ROM 通常 3~5MB，留足余量但仍拦截明显异常的大文件
  var MAX_SIZE = 48 * 1024 * 1024;

  // 卡带内置的游戏：romset 是内核识别游戏用的驱动短名，alias 用于匹配中文/英文文件名
  var GAMES = [
    {
      romset: 'dino',
      title: '恐龙快打',
      sub: 'Cadillacs and Dinosaurs',
      alias: ['dino', 'cadillacs', '恐龙快打', '恐龙'],
      cover: 'linear-gradient(135deg, #f2871f, #a72b0c)'
    },
    {
      romset: 'wofr1',
      title: '三国志II 吞食天地',
      sub: 'Warriors of Fate',
      alias: ['wofr1', 'wof', 'warriors of fate', '三国志', '吞食天地'],
      cover: 'linear-gradient(135deg, #1f8a52, #0a3b23)'
    }
  ];

  // 内核 ROM 校验表：来自 fbalpha2012_cps1 驱动源码中必需（非 BRF_OPT）ROM 的 CRC
  // 用于在启动前判断 zip 内容到底是哪个 romset，避免文件名与内容不一致导致黑屏
  var SETS = {
    dino: [0x8f4e585e, 0x9278aa12, 0x66d23de2, 0x8da4f917, 0x6c40f603, 0x9c8fc2d, 0x637ff38f,
      0x470befee, 0x22bfb7a3, 0xe7599ac4, 0x211b4b15, 0x605fdb0b, 0x60927775, 0x770f4c47,
      0x2f273ffc, 0x2c67821d],
    wof: [0xd708505, 0x608c17e3, 0xd9cb9bf, 0x45227027, 0xc5ca2460, 0xe349551c, 0x291f0f0b,
      0x3edeb949, 0x1abd14d6, 0xb27948e3, 0xc9183a0d, 0x611268cf, 0x20f55ca9, 0xbfcf6f52,
      0x36642e88],
    wofr1: [0x11fb2ed1, 0x479b3f24, 0xd9cb9bf, 0x45227027, 0xc5ca2460, 0xe349551c, 0x291f0f0b,
      0x3edeb949, 0x1abd14d6, 0xb27948e3, 0xc9183a0d, 0x611268cf, 0x20f55ca9, 0xbfcf6f52,
      0x36642e88]
  };

  function $(id) { return document.getElementById(id); }

  var toastTimer = 0;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function setStatus(msg, type) {
    var el = $('arcStatus');
    el.textContent = msg || '';
    el.className = 'status' + (type ? ' ' + type : '');
  }

  var started = false;
  var pending = null; // { file: File, romset: string }
  var biosFile = null; // 可选：pgm.zip / neogeo.zip 等 BIOS 包

  // ===== 内核日志：把控制台与内核输出收集到页面里，便于定位启动失败 =====
  var LOGS = [];

  function pushLog(line) {
    var text = String(line).replace(/\u001b\[[0-9;]*m/g, '');
    LOGS.push(text);
    if (LOGS.length > 300) LOGS.shift();
    var box = $('arcLog');
    if (box) box.textContent = LOGS.join('\n');
  }

  function hookConsole() {
    ['log', 'warn', 'error'].forEach(function (key) {
      var orig = console[key];
      console[key] = function () {
        pushLog(key + ': ' + Array.prototype.slice.call(arguments).join(' '));
        if (orig) { orig.apply(console, arguments); }
      };
    });
  }

  // 内核输出走 Module.print / printErr，必须在 startGame 之前挂钩
  function hookCoreOutput() {
    var timer = setInterval(function () {
      if (!window.EmulatorJS || window.EmulatorJS.__logHooked) return;
      var proto = window.EmulatorJS.prototype;
      var origStart = proto.startGame;
      proto.startGame = function () {
        try {
          var self = this;
          ['print', 'printErr'].forEach(function (key) {
            var orig = self.Module[key];
            self.Module[key] = function (x) { pushLog(key + '> ' + x); if (orig) { orig(x); } };
          });
          pushLog('startGame: /' + this.fileName);
        } catch (e) {
          pushLog('hook err: ' + e.message);
        }
        return origStart.apply(this, arguments);
      };
      window.EmulatorJS.__logHooked = true;
      clearInterval(timer);
    }, 20);
  }

  function renderGames() {
    var grid = $('arcGrid');
    GAMES.forEach(function (g) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'arc-item';
      btn.innerHTML =
        '<span class="arc-cover" style="background:' + g.cover + '">' + g.sub + '</span>' +
        '<span class="arc-meta"><b>' + g.title + '</b><i>' + g.sub + '</i>' +
        '<code>' + g.romset + '</code></span>';
      btn.addEventListener('click', function () {
        if (started) return;
        pending = { file: null, romset: g.romset };
        setStatus('请选择《' + g.title + '》的 ROM（romset：' + g.romset + '）', '');
        $('arcFile').click();
      });
      grid.appendChild(btn);
    });
  }

  // 读取 zip 中央目录，取出条目 CRC 与文件名；顺带验证 PK 头
  // 返回 { crcs: [], names: [] }，失败返回 null
  function parseCrcs(buffer) {
    var len = buffer.byteLength;
    if (len < 22) return null;
    var dv = new DataView(buffer);
    if (dv.getUint8(0) !== 0x50 || dv.getUint8(1) !== 0x4B) return null;
    var eocd = -1;
    for (var i = len - 22; i >= Math.max(0, len - 65558); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    var count = dv.getUint16(eocd + 10, true);
    var off = dv.getUint32(eocd + 16, true);
    var crcs = [];
    var names = [];
    var decoder = new TextDecoder('utf-8');
    for (var n = 0; n < count; n++) {
      if (off + 46 > len || dv.getUint32(off, true) !== 0x02014b50) return null;
      crcs.push(dv.getUint32(off + 16, true));
      var nameLen = dv.getUint16(off + 28, true);
      names.push(decoder.decode(new Uint8Array(buffer, off + 46, nameLen)));
      off += 46 + nameLen + dv.getUint16(off + 30, true) + dv.getUint16(off + 32, true);
    }
    return crcs.length ? { crcs: crcs, names: names } : null;
  }

  function readCrcs(file) {
    return new Promise(function (resolve) {
      var reader = new FileReader();
      reader.onload = function () { resolve(parseCrcs(reader.result)); };
      reader.onerror = function () { resolve(null); };
      reader.readAsArrayBuffer(file);
    });
  }

  // 与内置校验表比对，返回最接近的 romset
  function matchSet(crcList) {
    var has = {};
    crcList.forEach(function (c) { has[c] = true; });
    var best = null;
    Object.keys(SETS).forEach(function (name) {
      var need = SETS[name];
      var hit = 0;
      for (var i = 0; i < need.length; i++) {
        if (has[need[i]]) hit++;
      }
      var ratio = hit / need.length;
      if (!best || ratio > best.ratio) {
        best = { name: name, hit: hit, total: need.length, ratio: ratio };
      }
    });
    return best;
  }

  // 文件名兜底：精确匹配卡片 romset，其次别名，最后当作自定义短名
  function detectRomset(filename) {
    var base = filename.replace(/\.[^.]+$/, '');
    var key = base.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!key) return '';
    for (var i = 0; i < GAMES.length; i++) {
      if (GAMES[i].romset === key) return key;
    }
    var lower = base.toLowerCase();
    for (i = 0; i < GAMES.length; i++) {
      for (var j = 0; j < GAMES[i].alias.length; j++) {
        if (lower.indexOf(GAMES[i].alias[j]) >= 0) return GAMES[i].romset;
      }
    }
    return key;
  }

  function startEmulator(file, romset) {
    window.EJS_player = '#game';
    window.EJS_core = EJS_CORE;
    // 街机模式下该值会成为写入虚拟文件系统的文件名，内核据此识别 romset，带上 .zip 后缀
    window.EJS_gameName = romset + '.zip';
    window.EJS_gameUrl = URL.createObjectURL(file);
    window.EJS_pathtodata = EJS_DATA_PATH;
    window.EJS_color = '#1457d9';
    window.EJS_language = 'zh-CN';
    window.EJS_startOnLoaded = true;
    window.EJS_threads = false;
    // 可选 BIOS（pgm.zip / neogeo.zip 等），由 EmulatorJS 解包后放进虚拟文件系统
    if (biosFile) {
      window.EJS_biosUrl = URL.createObjectURL(biosFile);
    }
    // 默认键位：WASD 方向，J = B，K = A，5 = 投币，Enter = 开始，U/I/O/P 为额外按键
    // 索引含义：0 = B，1 = Y，2 = Select（街机即投币），3 = Start，4~7 = 上/下/左/右，8 = A，9 = X，10 = L，11 = R
    // 注意：压缩版 EmulatorJS 对该配置是整体替换而非合并，必须提供 4 个玩家的完整结构
    window.EJS_defaultControls = {
      0: {
        0: { value: 'j', value2: 'BUTTON_2' },
        1: { value: 'u', value2: 'BUTTON_4' },
        2: { value: '5', value2: 'SELECT' },
        3: { value: 'enter', value2: 'START' },
        4: { value: 'w', value2: 'DPAD_UP' },
        5: { value: 's', value2: 'DPAD_DOWN' },
        6: { value: 'a', value2: 'DPAD_LEFT' },
        7: { value: 'd', value2: 'DPAD_RIGHT' },
        8: { value: 'k', value2: 'BUTTON_1' },
        9: { value: 'i', value2: 'BUTTON_3' },
        10: { value: 'o', value2: 'BUTTON_5' },
        11: { value: 'p', value2: 'BUTTON_6' }
      },
      1: {},
      2: {},
      3: {}
    };

    $('arcName').textContent = file.name + ' · ' + romset;
    $('arcPick').hidden = true;
    $('arcPlay').hidden = false;
    $('arcLogBox').hidden = false;

    hookConsole();
    hookCoreOutput();
    pushLog('准备启动：core=' + EJS_CORE + ' romset=' + romset + ' size=' + file.size +
      (biosFile ? ' bios=' + biosFile.name : ''));

    var script = document.createElement('script');
    script.src = EJS_DATA_PATH + 'loader.js';
    script.onerror = function () {
      toast('模拟器资源加载失败');
      $('arcPlay').hidden = true;
      $('arcPick').hidden = false;
      setStatus('模拟器资源加载失败，请确认 web/emulatorjs 目录完整', 'err');
      started = false;
    };
    document.body.appendChild(script);
  }

  function begin() {
    if (started || !pending || !pending.file) return;
    var romset = ($('arcRomset').value || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!romset) {
      setStatus('romset 短名只能由字母、数字、下划线组成，例如 dino、wofr1', 'err');
      return;
    }
    started = true;
    setStatus('');
    startEmulator(pending.file, romset);
  }

  function handleFile(file) {
    if (started || !file) return;
    if (!/\.zip$/i.test(file.name)) {
      setStatus('街机 ROM 需要是 .zip 压缩包，7z / rar 无法被内核识别', 'err');
      return;
    }
    if (file.size > MAX_SIZE) {
      setStatus('文件超过 48MB，不像是 CPS1 的 ROM', 'err');
      return;
    }
    readCrcs(file).then(function (info) {
      if (started) return;
      if (!info) {
        setStatus('不是有效的 zip 文件', 'err');
        return;
      }
      var m = matchSet(info.crcs);
      var guess = detectRomset(file.name) || (pending && pending.romset) || '';
      var exact = m && m.ratio === 1;
      var romset = exact ? m.name : (guess || m.name);
      pending = { file: file, romset: romset };
      $('arcRomsetRow').hidden = false;
      $('arcRomset').value = romset;

      if (exact) {
        setStatus('ROM 校验通过：' + m.name + '（' + m.total + '/' + m.total + '）', 'ok');
        begin();
        return;
      }
      var hint = m
        ? '最接近 ' + m.name + '，匹配 ' + m.hit + '/' + m.total + '（' + Math.round(m.ratio * 100) + '%）'
        : '未匹配任何内置校验表';
      var inside = '压缩包内 ' + info.names.length + ' 个文件：' +
        info.names.slice(0, 3).join('、') + (info.names.length > 3 ? ' …' : '') + '。';
      setStatus('ROM 校验不匹配：' + hint + '。' + inside +
        '可能是改版、汉化或非标准 dump，启动后大概率黑屏；若确认 romset 短名，可直接修改后点开始。', 'err');
    });
  }

  function init() {
    renderGames();

    var drop = $('arcDrop');
    var input = $('arcFile');

    drop.addEventListener('click', function () { input.click(); });
    drop.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        input.click();
      }
    });
    input.addEventListener('change', function () {
      handleFile(input.files[0]);
      input.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (name) {
      drop.addEventListener(name, function (e) {
        e.preventDefault();
        drop.classList.add('over');
      });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      drop.addEventListener(name, function (e) {
        e.preventDefault();
        drop.classList.remove('over');
      });
    });
    drop.addEventListener('drop', function (e) {
      handleFile(e.dataTransfer && e.dataTransfer.files[0]);
    });

    var biosInput = $('arcBiosFile');
    $('arcBiosPick').addEventListener('click', function () { biosInput.click(); });
    $('arcBios').addEventListener('click', function () { biosInput.click(); });
    biosInput.addEventListener('change', function () {
      var f = biosInput.files[0];
      biosInput.value = '';
      if (!f) return;
      if (!/\.zip$/i.test(f.name)) {
        setStatus('BIOS 需要是 .zip 文件', 'err');
        return;
      }
      if (f.size > 32 * 1024 * 1024) {
        setStatus('BIOS 文件过大', 'err');
        return;
      }
      checkZip(f).then(function (ok) {
        if (!ok) {
          setStatus('BIOS 不是有效的 zip 文件', 'err');
          return;
        }
        biosFile = f;
        $('arcBios').value = f.name;
        setStatus('已附加 BIOS：' + f.name, 'ok');
      });
    });

    $('arcStart').addEventListener('click', begin);
    $('arcRomset').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') begin();
    });

    $('arcLogCopy').addEventListener('click', function () {
      var text = LOGS.join('\n');
      if (!text) { toast('暂无日志'); return; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { toast('日志已复制'); }, function () { toast('复制失败，请手动选择文本'); });
      } else {
        toast('复制失败，请手动选择文本');
      }
    });

    // 模拟器无法干净销毁，更换游戏时直接刷新页面
    $('arcReload').addEventListener('click', function () { location.reload(); });
  }

  init();
})();
