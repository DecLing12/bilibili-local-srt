// ==UserScript==
// @name         Bilibili 本地 SRT 字幕播放器
// @namespace    local.bilibili.srt
// @version      1.0.0
// @description  上传本地 SRT 字幕，支持全屏、SPA、字幕同步
// @match        https://www.bilibili.com/video/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    /* =====================================================
       一、可调参数
    ===================================================== */

    const CONFIG = {
        // 字幕字号
        fontSize: 28,

        // 字幕颜色
        color: '#ffffff',

        // 字幕背景
        background: 'rgba(0,0,0,0.35)',

        // 字幕距离播放器底部的距离
        bottomOffset: 85,

        // 字幕最大宽度
        maxWidth: '80%',

        // 按钮宽度和高度
        buttonWidth: 92,
        buttonHeight: 30,

        // 按钮距离播放器右侧距离
        buttonRight: 145,

        // 按钮距离控制栏底部距离
        buttonBottom: 12,

        // 降级模式隐藏延时（毫秒）
        hideDelay: 3000,

        // 字幕刷新间隔（毫秒）
        refreshInterval: 50,

        // 最大重试次数
        maxRetries: 60,

        // 重试间隔（毫秒）
        retryInterval: 1000,

        // Toast 显示时间
        toastDuration: 2500,

        // 单条字幕最大字符数
        maxTextLength: 2000
    };

    /* =====================================================
       二、播放器候选选择器
    ===================================================== */

    const SELECTORS = {
        player: [
            '.bpx-player-container',
            '.bilibili-player-video',
            '#bilibili-player',
            '.bilibili-player',
            '.video-container-v1',
            '[data-player-container]'
        ],

        control: [
            '.bpx-player-control-bottom',
            '.bpx-player-control-wrap',
            '.bilibili-player-video-control-wrap',
            '.bilibili-player-video-control-bottom',
            '[class*="player-control-bottom"]',
            '[class*="player-control-wrap"]'
        ],

        progress: [
            '.bpx-player-progress-wrap',
            '.bpx-player-progress',
            '.bilibili-player-video-progress',
            '[class*="player-progress"]'
        ]
    };

    /* =====================================================
       三、全局状态
    ===================================================== */

    let player = null;
    let video = null;
    let control = null;

    let uiHost = null;
    let uiRoot = null;

    let uploadButton = null;
    let closeButton = null;
    let fileInput = null;
    let subtitleLayer = null;
    let toastElement = null;

    let cues = [];
    let prefixMaxEnd = [];

    let rafId = null;
    let lastFrameTime = 0;
    let lastRenderedText = '';

    let uploadToken = 0;
    let routeToken = '';

    let retryCount = 0;
    let retryTimer = null;

    let hideTimer = null;
    let toastTimer = null;

    let observer = null;
    let observedRoots = new Set();

    let listenerController = null;
    let videoListenerController = null;

    let fallbackVisible = true;

    /* =====================================================
       四、递归搜索开放 Shadow DOM
    ===================================================== */

    function getAllRoots(root = document, roots = []) {
        if (!root || roots.includes(root)) {
            return roots;
        }

        roots.push(root);

        let elements = [];

        try {
            elements = root.querySelectorAll('*');
        } catch (error) {
            return roots;
        }

        for (const element of elements) {
            if (element.shadowRoot) {
                getAllRoots(element.shadowRoot, roots);
            }
        }

        return roots;
    }

    function queryAllDeep(selectors, root = document) {
        const results = [];

        for (const currentRoot of getAllRoots(root)) {
            for (const selector of selectors) {
                try {
                    results.push(
                        ...currentRoot.querySelectorAll(selector)
                    );
                } catch (error) {
                    console.debug('[SRT] 选择器查询失败', error);
                }
            }
        }

        return [...new Set(results)];
    }

    function queryDeep(selectors, root = document) {
        return queryAllDeep(selectors, root)[0] || null;
    }

    /* =====================================================
       五、寻找当前主播放器
    ===================================================== */

    function isVisible(element) {
        if (!element || !element.isConnected) {
            return false;
        }

        const rect = element.getBoundingClientRect();

        return rect.width > 0 && rect.height > 0;
    }

    function findMainPlayer() {
        const candidates = queryAllDeep(SELECTORS.player)
            .filter(isVisible);

        // 优先选择包含 video 的播放器
        for (const candidate of candidates) {
            if (queryDeep(['video'], candidate)) {
                return candidate;
            }
        }

        return candidates[0] || null;
    }

    function findMainVideo(container) {
        if (!container) return null;

        const videos = queryAllDeep(['video'], container)
            .filter(isVisible);

        if (!videos.length) {
            return null;
        }

        // 优先选择面积最大的可见视频元素
        videos.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();

            return rb.width * rb.height -
                   ra.width * ra.height;
        });

        return videos[0];
    }

    function findControl(container) {
        if (!container) return null;

        return queryAllDeep(SELECTORS.control, container)
            .find(isVisible) || null;
    }

    /* =====================================================
       六、SRT 时间解析
    ===================================================== */

    function parseTimestamp(value) {
        const match = value.trim().match(
            /^(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/
        );

        if (!match) {
            return NaN;
        }

        const hours = Number(match[1]);
        const minutes = Number(match[2]);
        const seconds = Number(match[3]);

        // 将 1 位或 2 位小数补齐为毫秒
        const milliseconds = Number(
            match[4].padEnd(3, '0')
        );

        if (minutes >= 60 || seconds >= 60) {
            return NaN;
        }

        return (
            hours * 3600 +
            minutes * 60 +
            seconds +
            milliseconds / 1000
        );
    }

    /* =====================================================
       七、SRT 文件解析
    ===================================================== */

    function parseSRT(content) {
        if (typeof content !== 'string') {
            throw new Error('无法读取字幕文件');
        }

        // 去除 BOM，统一 Windows、Mac 换行符
        const normalized = content
            .replace(/^\uFEFF/, '')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .trim();

        if (!normalized) {
            throw new Error('字幕文件为空');
        }

        // 允许空白行中包含空格或制表符
        const blocks = normalized.split(/\n[ \t]*\n+/);

        const parsed = [];
        let invalidCount = 0;

        for (const block of blocks) {
            const lines = block.split('\n');

            // 寻找时间轴，允许没有字幕序号
            const timeIndex = lines.findIndex(line =>
                /^\s*\d+:\d{1,2}:\d{1,2}[,.]\d{1,3}\s*-->/.test(
                    line
                )
            );

            if (timeIndex === -1) {
                invalidCount++;
                continue;
            }

            const timeline = lines[timeIndex];

            const timeMatch = timeline.match(
                /^\s*(\d+:\d{1,2}:\d{1,2}[,.]\d{1,3})\s*-->\s*(\d+:\d{1,2}:\d{1,2}[,.]\d{1,3})(?:\s+.*)?\s*$/
            );

            if (!timeMatch) {
                invalidCount++;
                continue;
            }

            const start = parseTimestamp(timeMatch[1]);
            const end = parseTimestamp(timeMatch[2]);

            // 跳过倒置或零时长时间轴
            if (
                !Number.isFinite(start) ||
                !Number.isFinite(end) ||
                end <= start
            ) {
                invalidCount++;
                continue;
            }

            let text = lines
                .slice(timeIndex + 1)
                .join('\n')
                .trim();

            if (!text) {
                invalidCount++;
                continue;
            }

            // 超长文本截断，避免占满播放器
            if (text.length > CONFIG.maxTextLength) {
                text = text.slice(
                    0,
                    CONFIG.maxTextLength
                ) + '…';
            }

            parsed.push({
                start,
                end,
                text
            });
        }

        if (!parsed.length) {
            throw new Error(
                '字幕文件格式无法识别，请检查 SRT 时间轴'
            );
        }

        // 按开始时间排序
        parsed.sort((a, b) => a.start - b.start);

        return {
            cues: parsed,
            invalidCount
        };
    }

    /* =====================================================
       八、建立字幕时间索引
    ===================================================== */

    function buildTimeIndex() {
        prefixMaxEnd = [];

        let maximum = -Infinity;

        for (const cue of cues) {
            maximum = Math.max(maximum, cue.end);
            prefixMaxEnd.push(maximum);
        }
    }

    /* =====================================================
       九、根据播放时间寻找字幕
    ===================================================== */

    function findSubtitle(time) {
        let left = 0;
        let right = cues.length - 1;

        // 二分查找最后一个 start <= time 的字幕
        while (left <= right) {
            const middle = (left + right) >> 1;

            if (cues[middle].start <= time) {
                left = middle + 1;
            } else {
                right = middle - 1;
            }
        }

        // 有重叠时选择开始时间最早的匹配项
        let selected = null;

        for (let i = right; i >= 0; i--) {
            // 前面所有字幕都已经结束
            if (prefixMaxEnd[i] <= time) {
                break;
            }

            const cue = cues[i];

            if (
                time >= cue.start &&
                time < cue.end
            ) {
                selected = cue;
            }
        }

        return selected;
    }

    /* =====================================================
       十、创建 UI 样式
    ===================================================== */

    function getStyle() {
        return `
            :host {
                position: absolute;
                inset: 0;
                display: block;
                pointer-events: none;
                z-index: 30;
                overflow: hidden;
                font-family: Arial, "Microsoft YaHei", sans-serif;
            }

            #upload,
            #close {
                box-sizing: border-box;
                height: ${CONFIG.buttonHeight}px;
                border: 0;
                border-radius: 5px;
                color: #fff;
                background: rgba(35,35,35,0.72);
                font-size: 13px;
                cursor: pointer;
                pointer-events: auto;
                white-space: nowrap;
                transition: background .2s, opacity .2s;
            }

            #upload:hover,
            #close:hover {
                background: #00aeec;
            }

            #upload {
                position: absolute;
                right: ${CONFIG.buttonRight}px;
                bottom: ${CONFIG.buttonBottom}px;
                width: ${CONFIG.buttonWidth}px;
            }

            #close {
                position: absolute;
                right: ${CONFIG.buttonRight + CONFIG.buttonWidth + 6}px;
                bottom: ${CONFIG.buttonBottom}px;
                width: 48px;
                display: none;
            }

            #subtitle {
                display: none;
                position: absolute;
                left: 50%;
                bottom: ${CONFIG.bottomOffset}px;
                transform: translateX(-50%);
                width: max-content;
                max-width: ${CONFIG.maxWidth};
                box-sizing: border-box;
                padding: 5px 12px;
                border-radius: 4px;
                color: ${CONFIG.color};
                background: ${CONFIG.background};
                font-size: ${CONFIG.fontSize}px;
                font-weight: 600;
                line-height: 1.5;
                text-align: center;
                white-space: pre-wrap;
                overflow-wrap: anywhere;
                text-shadow:
                    -1px -1px 1px #000,
                     1px -1px 1px #000,
                    -1px  1px 1px #000,
                     1px  1px 1px #000,
                     2px  2px 3px #000;
                pointer-events: none;
            }

            #toast {
                display: none;
                position: absolute;
                left: 50%;
                top: 15%;
                transform: translateX(-50%);
                max-width: 80%;
                padding: 9px 15px;
                border-radius: 6px;
                color: #fff;
                background: rgba(25,25,25,.9);
                font-size: 14px;
                text-align: center;
                pointer-events: none;
            }

            .controls-hidden {
                opacity: 0 !important;
                pointer-events: none !important;
            }
        `;
    }

    /* =====================================================
       十一、创建字幕层和按钮
    ===================================================== */

    function createUI() {
        uiHost = document.createElement('div');
        uiHost.setAttribute('data-local-srt', 'true');

        // 开放 Shadow DOM，避免 B 站 CSS 污染
        uiRoot = uiHost.attachShadow({
            mode: 'open'
        });

        const style = document.createElement('style');
        style.textContent = getStyle();

        uploadButton = document.createElement('button');
        uploadButton.id = 'upload';
        uploadButton.type = 'button';
        uploadButton.textContent = '上传字幕';
        uploadButton.title = '上传本地 SRT 字幕';

        closeButton = document.createElement('button');
        closeButton.id = 'close';
        closeButton.type = 'button';
        closeButton.textContent = '关闭';
        closeButton.title = '清除当前字幕';

        fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.srt,text/plain';
        fileInput.style.display = 'none';

        subtitleLayer = document.createElement('div');
        subtitleLayer.id = 'subtitle';

        toastElement = document.createElement('div');
        toastElement.id = 'toast';

        uiRoot.append(
            style,
            subtitleLayer,
            uploadButton,
            closeButton,
            fileInput,
            toastElement
        );

        // 仅阻止自定义按钮自身事件，
        // 不拦截播放器其他区域的点击和拖动。
        for (const button of [
            uploadButton,
            closeButton
        ]) {
            button.addEventListener('pointerdown', event => {
                event.stopPropagation();
            });

            button.addEventListener('click', event => {
                event.stopPropagation();
            });
        }

        uploadButton.addEventListener('click', () => {
            fileInput.click();
        });

        closeButton.addEventListener('click', () => {
            clearSubtitles(true);
        });

        fileInput.addEventListener('change', handleUpload);
    }

    /* =====================================================
       十二、挂载 UI
    ===================================================== */

    function mountUI() {
        if (!player || !video) return;

        if (!uiHost) {
            createUI();
        }

        if (uiHost.parentNode !== player) {
            player.appendChild(uiHost);
        }

        const position = getComputedStyle(player).position;

        // 确保绝对定位相对于播放器
        if (position === 'static') {
            player.style.position = 'relative';
        }

        control = findControl(player);

        updateButtonVisibility();
    }

    /* =====================================================
       十三、字幕渲染
    ===================================================== */

    function renderSubtitle(force = false) {
        if (
            !video ||
            !subtitleLayer ||
            !cues.length
        ) {
            return;
        }

        const cue = findSubtitle(video.currentTime);
        const text = cue ? cue.text : '';

        // 内容没有变化时不重复修改 DOM
        if (!force && text === lastRenderedText) {
            return;
        }

        lastRenderedText = text;

        if (!text) {
            subtitleLayer.textContent = '';
            subtitleLayer.style.display = 'none';
            return;
        }

        // 使用 textContent 防止 HTML 注入
        // SRT 中的标签会作为普通文本显示
        subtitleLayer.textContent = text;
        subtitleLayer.style.display = 'block';
    }

    /* =====================================================
       十四、字幕同步循环
    ===================================================== */

    function startSync() {
        stopSync();

        if (!cues.length || !video) {
            return;
        }

        function loop(timestamp) {
            if (!cues.length || !video) {
                rafId = null;
                return;
            }

            // 节流，减少 DOM 和计算开销
            if (
                timestamp - lastFrameTime >=
                CONFIG.refreshInterval
            ) {
                lastFrameTime = timestamp;
                renderSubtitle();
            }

            rafId = requestAnimationFrame(loop);
        }

        rafId = requestAnimationFrame(loop);
    }

    function stopSync() {
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }

        lastFrameTime = 0;
    }

    /* =====================================================
       十五、Toast 提示
    ===================================================== */

    function showToast(message) {
        if (!toastElement) return;

        clearTimeout(toastTimer);

        toastElement.textContent = message;
        toastElement.style.display = 'block';

        toastTimer = setTimeout(() => {
            if (toastElement) {
                toastElement.style.display = 'none';
            }
        }, CONFIG.toastDuration);
    }

    /* =====================================================
       十六、读取上传文件
    ===================================================== */

    async function handleUpload() {
        const file = fileInput?.files?.[0];

        if (!file) return;

        // 防止快速连续上传造成旧结果覆盖新结果
        const currentToken = ++uploadToken;

        try {
            const content = await file.text();

            if (currentToken !== uploadToken) {
                return;
            }

            const result = parseSRT(content);

            cues = result.cues;
            buildTimeIndex();

            lastRenderedText = '';

            closeButton.style.display = 'block';

            renderSubtitle(true);
            startSync();

            let message =
                `字幕已加载，共 ${cues.length} 条`;

            if (result.invalidCount > 0) {
                message +=
                    `，跳过 ${result.invalidCount} 条异常字幕`;
            }

            showToast(message);

        } catch (error) {
            if (currentToken !== uploadToken) {
                return;
            }

            showToast(
                error?.message || '字幕读取失败'
            );

        } finally {
            if (
                currentToken === uploadToken &&
                fileInput
            ) {
                // 允许再次选择同一个文件
                fileInput.value = '';
            }
        }
    }

    /* =====================================================
       十七、清除字幕
    ===================================================== */

    function clearSubtitles(showMessage = false) {
        uploadToken++;

        stopSync();

        cues = [];
        prefixMaxEnd = [];
        lastRenderedText = '';

        if (subtitleLayer) {
            subtitleLayer.textContent = '';
            subtitleLayer.style.display = 'none';
        }

        if (closeButton) {
            closeButton.style.display = 'none';
        }

        if (fileInput) {
            fileInput.value = '';
        }

        if (showMessage) {
            showToast('字幕已关闭');
        }
    }

    /* =====================================================
       十八、绑定视频事件
    ===================================================== */

    function bindVideoEvents() {
        videoListenerController?.abort();

        videoListenerController =
            new AbortController();

        const signal = videoListenerController.signal;

        const refresh = () => {
            renderSubtitle(true);
        };

        // 暂停、跳转、倍速变化、视频加载时刷新
        for (const eventName of [
            'timeupdate',
            'seeking',
            'seeked',
            'ratechange',
            'loadedmetadata',
            'play',
            'pause'
        ]) {
            video.addEventListener(
                eventName,
                refresh,
                { signal }
            );
        }

        // 画中画切换时刷新状态
        video.addEventListener(
            'enterpictureinpicture',
            refresh,
            { signal }
        );

        video.addEventListener(
            'leavepictureinpicture',
            refresh,
            { signal }
        );
    }

    /* =====================================================
       十九、控制栏显隐检测
    ===================================================== */

    function isControlVisible() {
        if (!control || !control.isConnected) {
            return null;
        }

        const rect = control.getBoundingClientRect();

        if (rect.width <= 0 || rect.height <= 0) {
            return false;
        }

        let element = control;

        // 检查控制栏及其父元素的实际可见状态
        while (element && element !== player) {
            const style = getComputedStyle(element);
            const className =
                String(element.className || '');

            if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number(style.opacity) < 0.05 ||
                className.includes(
                    'bpx-state-control-hide'
                )
            ) {
                return false;
            }

            element = element.parentElement;
        }

        return true;
    }

    function updateButtonVisibility() {
        if (!uploadButton || !closeButton) {
            return;
        }

        const actualVisibility = isControlVisible();

        const visible = actualVisibility === null
            ? fallbackVisible
            : actualVisibility && fallbackVisible;
            ? fallbackVisible
            : actualVisibility;

        uploadButton.classList.toggle(
            'controls-hidden',
            !visible
        );

        closeButton.classList.toggle(
            'controls-hidden',
            !visible
        );
    }

    /* =====================================================
       二十、降级鼠标显隐逻辑
    ===================================================== */

    function showFallbackControls() {
        fallbackVisible = true;
        updateButtonVisibility();

        clearTimeout(hideTimer);

        hideTimer = setTimeout(() => {
            fallbackVisible = false;
            updateButtonVisibility();
        }, CONFIG.hideDelay);
    }

    function bindPlayerEvents() {
        listenerController?.abort();

        listenerController = new AbortController();

        const signal = listenerController.signal;

        player.addEventListener(
            'mousemove',
            showFallbackControls,
            { signal }
        );

        player.addEventListener(
            'pointermove',
            showFallbackControls,
            { signal }
        );

        player.addEventListener(
            'pointerleave',
            () => {
                clearTimeout(hideTimer);
                fallbackVisible = false;
                updateButtonVisibility();
            },
            { signal }
        );

        showFallbackControls();
    }

    /* =====================================================
       二十一、初始化播放器
    ===================================================== */

    function initialize() {
        const newPlayer = findMainPlayer();

        if (!newPlayer) {
            return false;
        }

        const newVideo = findMainVideo(newPlayer);

        if (!newVideo) {
            return false;
        }

        // 播放器或视频元素发生替换
        if (
            newPlayer !== player ||
            newVideo !== video
        ) {
            clearSubtitles(false);

            player = newPlayer;
            video = newVideo;

            bindVideoEvents();
            bindPlayerEvents();
        }

        mountUI();

        return true;
    }

    /* =====================================================
       二十二、有限次数重试
    ===================================================== */

    function startRetry() {
        clearInterval(retryTimer);

        retryCount = 0;

        if (initialize()) {
            return;
        }

        retryTimer = setInterval(() => {
            retryCount++;

            if (
                initialize() ||
                retryCount >= CONFIG.maxRetries
            ) {
                clearInterval(retryTimer);
                retryTimer = null;

                if (!player) {
                    console.warn(
                        '[SRT] 未找到播放器，已停止重试'
                    );
                }
            }
        }, CONFIG.retryInterval);
    }

    /* =====================================================
       二十三、SPA 路由变化
    ===================================================== */

    function getRouteToken() {
        const url = new URL(location.href);

        // cid 常用于区分视频分 P
        return [
            url.pathname,
            url.searchParams.get('p') || '1',
            url.searchParams.get('cid') || ''
        ].join('|');
    }

    function checkRoute() {
        const newToken = getRouteToken();

        if (newToken === routeToken) {
            return;
        }

        routeToken = newToken;

        // 换视频默认清除旧字幕
        clearSubtitles(false);

        player = null;
        video = null;
        control = null;

        startRetry();
    }

    /* =====================================================
       二十四、监听 DOM 重建
    ===================================================== */

    function observeRoots() {
        if (!observer) return;

        for (const root of getAllRoots(document)) {
            if (observedRoots.has(root)) {
                continue;
            }

            try {
                observer.observe(root, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: [
                        'class',
                        'style'
                    ]
                });

                observedRoots.add(root);
            } catch (error) {
                console.debug('[SRT] DOM 监听失败', error);
            }
        }
    }

    let mutationScheduled = false;

    function handleMutations() {
        if (mutationScheduled) return;

        mutationScheduled = true;

        // 合并大量 DOM 变化，避免重复执行
        setTimeout(() => {
            mutationScheduled = false;

            checkRoute();

            if (
                !player ||
                !player.isConnected ||
                !video ||
                !video.isConnected ||
                !uiHost ||
                !uiHost.isConnected
            ) {
                initialize();
            }

            if (
                control &&
                !control.isConnected
            ) {
                control = findControl(player);
            }

            updateButtonVisibility();
            observeRoots();
        }, 100);
    }

    observer = new MutationObserver(
        handleMutations
    );

    /* =====================================================
       二十五、全屏和页面事件
    ===================================================== */

    document.addEventListener(
        'fullscreenchange',
        () => {
            setTimeout(() => {
                initialize();
                updateButtonVisibility();
            }, 200);
        }
    );

    document.addEventListener(
        'webkitfullscreenchange',
        () => {
            setTimeout(() => {
                initialize();
                updateButtonVisibility();
            }, 200);
        }
    );

    window.addEventListener('resize', () => {
        updateButtonVisibility();
    });

    window.addEventListener('popstate', () => {
        setTimeout(checkRoute, 100);
    });

    window.addEventListener('hashchange', () => {
        setTimeout(checkRoute, 100);
    });

    // 补充检测 pushState / replaceState 引起的 SPA 跳转
    setInterval(() => {
        checkRoute();

        if (
            player &&
            (!video?.isConnected ||
             !uiHost?.isConnected)
        ) {
            initialize();
        }

        updateButtonVisibility();
    }, 1000);

    /* =====================================================
       二十六、启动脚本
    ===================================================== */

    routeToken = getRouteToken();

    observeRoots();
    startRetry();

    console.info(
        '[SRT] 本地字幕脚本已启动'
    );

})();
