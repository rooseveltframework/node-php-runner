<?php $title = 'from the template'; $read = function () { global $title; return $title; }; ?><p><?= $read() ?></p>
