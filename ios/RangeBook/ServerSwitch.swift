// Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file.
import WebKit

/// "Use a different server" on Range Book's sign-in page (1.0.1).
/// Signed out, there was no way back to the server-address screen short of the Settings app. The app adds a line
/// under the sign-in form, "Connected to demo.rangebook.org · Use a different server", and a tap on it opens the
/// server screen, the same as "Change server" when the server can't be reached. It's added by the app, so it works
/// with any Range Book server, whatever version it runs.
final class ServerSwitch: NSObject, WKScriptMessageHandler {
    var onChange: (() -> Void)?

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], body["cmd"] as? String == "changeServer" else { return }
        DispatchQueue.main.async { self.onChange?() }
    }

    static let script = """
    (function(){
      function add(){
        var f = document.getElementById('loginForm');
        if(!f || f.querySelector('.rbserver')) return;
        var p = document.createElement('p');
        p.className = 'note rbserver';
        p.style.marginTop = '14px';
        p.appendChild(document.createTextNode('Connected to ' + location.host + '. '));
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'linkbtn';
        b.textContent = 'Use a different server';
        b.addEventListener('click', function(){
          var H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rbApp;
          if(H) H.postMessage({cmd:'changeServer'});
        });
        p.appendChild(b);
        f.appendChild(p);
      }
      function watch(){ add(); new MutationObserver(add).observe(document.body, {childList:true, subtree:true}); }
      if(document.body) watch(); else document.addEventListener('DOMContentLoaded', watch);
    })();
    """
}
