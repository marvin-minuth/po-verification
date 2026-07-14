// Live updates + review actions for the TimberCore ERP UI. No framework.
(function () {
  "use strict";

  var STATUS_LABEL = {
    open: "open",
    awaiting_confirmation: "awaiting confirmation",
    confirmed: "confirmed",
    needs_review: "needs review",
  };

  // --- Server-Sent Events ---------------------------------------------------
  try {
    var es = new EventSource("/api/events");

    es.addEventListener("order.updated", function (ev) {
      var data = JSON.parse(ev.data);
      applyStatus(data.poId, data.status);

      // On the order detail page reload after a beat so the freshly written
      // verdicts and timeline appear.
      var panel = document.querySelector(".panel[data-po-id]");
      if (panel && Number(panel.getAttribute("data-po-id")) === data.poId) {
        setTimeout(function () {
          location.reload();
        }, 800);
      }
    });

    es.addEventListener("review.created", function () {
      bumpReviewCounter(1);
    });

    es.addEventListener("review.resolved", function () {
      bumpReviewCounter(-1);
    });

    es.addEventListener("confirmation.processed", function () {
      // On the Verification Center list page a freshly processed confirmation
      // changes a row's result badge/verdict summary, so reload after a beat
      // (same simple, robust approach the order detail page uses). Elsewhere
      // this is a no-op; badge changes ride on order.updated.
      if (document.querySelector('[data-page="verifications-list"]')) {
        setTimeout(function () {
          location.reload();
        }, 800);
      }
    });
  } catch (e) {
    /* EventSource unsupported — UI still works, just not live. */
  }

  function applyStatus(poId, status) {
    var row = document.querySelector('tr[data-po-id="' + poId + '"] .badge');
    if (row) swapBadge(row, status);
    var head = document.querySelector(".panel[data-po-id] .head-status .badge");
    var panel = document.querySelector(".panel[data-po-id]");
    if (head && panel && Number(panel.getAttribute("data-po-id")) === poId) {
      swapBadge(head, status);
    }
  }

  function swapBadge(el, status) {
    el.className = "badge status-" + status + " flash";
    el.setAttribute("data-status", status);
    el.textContent = STATUS_LABEL[status] || status;
    setTimeout(function () {
      el.classList.remove("flash");
    }, 950);
  }

  function bumpReviewCounter(delta) {
    var c = document.getElementById("review-counter");
    if (!c) return;
    // Floor at 0 so a resolve (delta -1) never renders a negative counter.
    var n = Math.max(0, (parseInt(c.textContent, 10) || 0) + delta);
    c.textContent = String(n);
    c.classList.toggle("hidden", n <= 0);
  }

  // --- Review resolve actions ----------------------------------------------
  var actions = document.querySelector(".review-actions");
  if (actions) {
    var reviewId = actions.getAttribute("data-review-id");
    actions.querySelectorAll("button[data-resolution]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var resolution = btn.getAttribute("data-resolution");
        var note = null;
        if (resolution === "rejected") {
          note = window.prompt("Note for the supplier (optional):") || undefined;
        }
        setBusy(true);
        fetch("/api/review/" + reviewId + "/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resolution: resolution, note: note }),
        })
          .then(function (r) {
            if (!r.ok) throw new Error("resolve failed: " + r.status);
            location.href = "/review";
          })
          .catch(function (err) {
            setBusy(false);
            alert(err.message);
          });
      });
    });
  }

  function setBusy(busy) {
    if (!actions) return;
    actions.querySelectorAll("button").forEach(function (b) {
      b.disabled = busy;
    });
  }
})();
