// Entry point: wires the Go services to the MyGo app and opens the reader window.
package main

import (
	"log"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
)

func main() {
	svc, err := newService()
	if err != nil {
		log.Fatal(err)
	}
	defer svc.Close()

	mygo.Bind(svc)
	mygo.Use(updater.Plugin)

	mygo.App.WhenReady(func() {
		mygo.NewWindow(mygo.WindowOptions{
			Title: "Libris",
			URL:   "/app/",
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
